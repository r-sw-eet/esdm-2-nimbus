import { FeelError } from '../feel/lexer.ts';
import { arithmeticFeel } from '../feel/feel.ts';
import { colonAt, splitTopLevel } from '../feel/mapping.ts';
import { type FeelNode, parseFeel } from '../feel/parser.ts';
import type { Aggregate, Command, Event, Model, ProcessManager } from './types.ts';

/** A process manager (0006) resolved for code generation. */

export type EmitValue =
    | { kind: 'null' }
    | { kind: 'map'; fields: Map<string, FeelNode> }
    | { kind: 'if'; condition: FeelNode; fields: Map<string, FeelNode> };

export interface ReactionPlan {
    eventType: string | null;
    timer: string | null;
    condition: FeelNode | null;
    set: Map<string, FeelNode>;
    setTimers: string[];
    cancelTimers: string[];
    emits: { command: Command; aggregate: Aggregate; value: EmitValue }[];
}

export interface PmPlan {
    name: string;
    correlationField: string;
    stateDefaults: Record<string, unknown>;
    hasCorrelationProperty: boolean;
    feed: Event[];
    startsWhen: string[];
    endsWhen: { name: string; node: FeelNode }[];
    timers: { name: string; after: { value: number; unit: string } | null; at: string | null }[];
    reactions: ReactionPlan[];
}

export interface PmResult {
    plan: PmPlan | null;
    errors: string[];
    warnings: string[];
}

const UNITS = ['seconds', 'minutes', 'hours', 'days', 'weeks', 'months', 'years'];

/** Splits a FEEL context literal into its entries; keys are names or string literals. */
export const parseContext = (source: string): Map<string, string> => {
    const body = source.trim();
    if (!body.startsWith('{') || !body.endsWith('}')) throw new FeelError('not a FEEL context literal');
    const entries = new Map<string, string>();
    for (const entry of splitTopLevel(body.slice(1, -1))) {
        if (entry.trim() === '') continue;
        const colon = colonAt(entry);
        if (colon < 0) throw new FeelError(`entry is not "key: value": "${entry.trim()}"`);
        let key = entry.slice(0, colon).trim();
        if (/^"[^"]*"$/.test(key)) key = key.slice(1, -1);
        else if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new FeelError(`"${key}" is not a key`);
        if (entries.has(key)) throw new FeelError(`"${key}" appears twice`);
        entries.set(key, entry.slice(colon + 1).trim());
    }
    return entries;
};

const fieldsOf = (source: string): Map<string, FeelNode> =>
    new Map([...parseContext(source)].map(([k, v]) => [k, parseFeel(v)]));

const emitValue = (source: string): EmitValue => {
    const s = source.trim();
    if (s === 'null') return { kind: 'null' };
    if (s.startsWith('{')) return { kind: 'map', fields: fieldsOf(s) };
    const m = /^if\s+([\s\S]+?)\s+then\s+(\{[\s\S]*\})\s+else\s+null$/.exec(s);
    if (m !== null) return { kind: 'if', condition: parseFeel(m[1]), fields: fieldsOf(m[2]) };
    throw new FeelError('an emit value is a context, null, or "if c then { ... } else null"');
};

/** Every `state.x` / `event.x` the expression reads, and any other free name. */
const roots = (
    node: FeelNode,
    out: { state: Set<string>; event: Set<string>; other: Set<string> },
    locals: string[] = [],
): void => {
    switch (node.t) {
        case 'path':
            if (node.target.t === 'id' && (node.target.name === 'state' || node.target.name === 'event')) {
                out[node.target.name].add(node.property);
                return;
            }
            return roots(node.target, out, locals);
        case 'id':
            if (!locals.includes(node.name)) out.other.add(node.name);
            return;
        case 'or':
        case 'and':
        case 'bin':
            roots(node.l, out, locals);
            return roots(node.r, out, locals);
        case 'not':
        case 'neg':
            return roots(node.e, out, locals);
        case 'call':
            for (const a of node.args) roots(a, out, locals);
            return;
        case 'cond':
            roots(node.c, out, locals);
            roots(node.a, out, locals);
            return roots(node.b, out, locals);
        case 'in':
            roots(node.e, out, locals);
            for (const i of node.list) roots(i, out, locals);
            return;
        case 'quant':
            roots(node.collection, out, locals);
            return roots(node.predicate, out, [...locals, node.variable]);
        case 'filter':
            roots(node.list, out, locals);
            return roots(node.cond, out, locals);
    }
};

/** Resolves a process manager and runs the 0006 validation (E1 to E8, W1 to W4). Prose ones get no plan. */
export const planProcessManager = (pm: ProcessManager, model: Model): PmResult => {
    const errors: string[] = [];
    const warnings: string[] = [];
    const at = (code: string, message: string) => `0006 ${code}: process manager "${pm.name}": ${message}`;
    if (!pm.feel) {
        warnings.push(`0006: process manager "${pm.name}" has prose rules and is skipped`);
        return { plan: null, errors, warnings };
    }
    if (pm.deliveryGuarantee !== 'at-least-once' || pm.idempotencyOwner !== 'self') {
        errors.push(at('v1', 'only deliveryGuarantee at-least-once with idempotency.owner self is compiled'));
    }
    if (pm.correlationSource !== 'event-field') errors.push(at('v1', 'only correlatedBy.source event-field is known'));

    const stateFields = pm.state.fields.map((f) => f.name);
    const stateTypes = Object.fromEntries(pm.state.fields.map((f) => ['state.' + f.name, f.jsonType]));
    const feed = new Map<string, Event>();
    const resolve = (ref: { boundedContext: string; aggregate: string; event: string }): Event | null => {
        const event = model.aggregate(ref.boundedContext, ref.aggregate)?.event(ref.event) ?? null;
        if (event === null) {
            errors.push(at('E1', `event "${ref.event}" does not exist`));
            return null;
        }
        if (!event.data.has(pm.correlationField)) {
            errors.push(at('E1', `"${pm.correlationField}" is not a data property of "${event.name}"`));
        }
        feed.set(event.type, event);
        return event;
    };
    const startsWhen = pm.startsWhen.map(resolve).filter((e): e is Event => e !== null).map((e) => e.type);
    const timerNames = pm.timers.map((t) => t.name);
    for (const timer of pm.timers) {
        if (timer.at !== null) {
            const field = pm.state.field(timer.at);
            if (field === null || field.jsonType !== 'string' || field.schema['format'] !== 'date-time') {
                errors.push(at('E3', `timer "${timer.name}" reads "${timer.at}", not a date-time string`));
            }
        }
        if (timer.after !== null && !UNITS.includes(timer.after.unit)) {
            errors.push(at('E3', `timer "${timer.name}" has the unit "${timer.after.unit}"`));
        }
    }

    const bind = (node: FeelNode, where: string, event: Event | null, code = 'E7') => {
        const found = { state: new Set<string>(), event: new Set<string>(), other: new Set<string>() };
        roots(node, found);
        for (const s of found.state) {
            if (!stateFields.includes(s)) errors.push(at(code, `${where}: no state property "${s}"`));
        }
        for (const e of found.event) {
            if (event === null) errors.push(at(code, `${where}: event is not bound here`));
            else if (!event.data.has(e)) errors.push(at(code, `${where}: "${event.name}" has no "${e}"`));
        }
        for (const o of found.other) errors.push(at(code, `${where}: "${o}" is neither state nor event`));
        // The 0002 arithmetic gate over declared types: `state.<p>` by the state schema, `event.<p>` by the
        // handled event's data schema.
        const types = { ...stateTypes };
        if (event !== null) {
            Object.assign(
                types,
                Object.fromEntries(Array.from(event.data).map((f) => ['event.' + f.name, f.jsonType])),
            );
        }
        for (const feelError of arithmeticFeel(node, types)) {
            errors.push(at(code, `${where}: ${feelError}`));
        }
    };

    const triggers = new Set<string>();
    const reactions: ReactionPlan[] = [];
    const armed = new Set<string>();
    const handled = new Set<string>();
    for (const reaction of pm.reactions) {
        const event = reaction.event !== null ? resolve(reaction.event) : null;
        const trigger = event !== null ? 'event:' + event.type : 'timer:' + reaction.timer;
        if (triggers.has(trigger)) errors.push(at('E4', `trigger ${trigger} appears in more than one reaction`));
        triggers.add(trigger);
        if (reaction.timer !== null) {
            handled.add(reaction.timer);
            if (!timerNames.includes(reaction.timer)) {
                errors.push(at('E2', `timer "${reaction.timer}" is not declared`));
            }
        }
        for (const t of [...reaction.setTimers, ...reaction.cancelTimers]) {
            if (!timerNames.includes(t)) errors.push(at('E2', `timer "${t}" is not declared`));
        }
        reaction.setTimers.forEach((t) => armed.add(t));
        const where = `reaction on ${trigger}`;
        let entries: Map<string, string>;
        try {
            entries = parseContext(reaction.rule);
        } catch (e) {
            if (!(e instanceof FeelError)) throw e;
            errors.push(at('E5', `${where}: ${e.message}`));
            continue;
        }
        const plan: ReactionPlan = {
            eventType: event?.type ?? null,
            timer: reaction.timer,
            condition: null,
            set: new Map(),
            setTimers: reaction.setTimers,
            cancelTimers: reaction.cancelTimers,
            emits: [],
        };
        try {
            for (const [key, value] of entries) {
                if (key === 'condition') {
                    plan.condition = parseFeel(value);
                    bind(plan.condition, where, event);
                } else if (key === 'set') {
                    plan.set = fieldsOf(value);
                    for (const [prop, node] of plan.set) {
                        if (!stateFields.includes(prop)) {
                            errors.push(at('E5', `${where}: set names "${prop}", not a state property`));
                        }
                        bind(node, where, event);
                    }
                } else if (key === 'emit') {
                    const emit = parseContext(value);
                    const declared = reaction.emits.map((c) => c.command);
                    if ([...emit.keys()].sort().join() !== [...declared].sort().join()) {
                        errors.push(at('E6', `${where}: emit keys are not exactly the emits commands`));
                    }
                    for (const ref of reaction.emits) {
                        const aggregate = model.aggregate(ref.boundedContext, ref.aggregate);
                        const command = aggregate?.commands.find((c) => c.name === ref.command) ?? null;
                        const source = emit.get(ref.command);
                        if (aggregate === null || command === null || source === undefined) {
                            if (command === null) {
                                errors.push(at('E6', `${where}: command "${ref.command}" does not exist`));
                            }
                            continue;
                        }
                        const v = emitValue(source);
                        if (v.kind !== 'null') {
                            if (v.kind === 'if') bind(v.condition, where, event);
                            for (const [field, node] of v.fields) {
                                if (!command.data.has(field) && field !== aggregate.identityField) {
                                    errors.push(at('E6', `${where}: "${field}" is not a field of "${command.name}"`));
                                }
                                bind(node, where, event);
                            }
                            for (const f of command.data) {
                                if (f.required && !v.fields.has(f.name)) {
                                    errors.push(at('E6', `${where}: "${command.name}" needs "${f.name}"`));
                                }
                            }
                        }
                        plan.emits.push({ command, aggregate, value: v });
                    }
                } else {
                    errors.push(at('E5', `${where}: "${key}" is not condition, set or emit`));
                }
            }
        } catch (e) {
            if (!(e instanceof FeelError)) throw e;
            errors.push(at('E5', `${where}: ${e.message}`));
            continue;
        }
        reactions.push(plan);
    }

    const endsWhen: { name: string; node: FeelNode }[] = [];
    for (const end of pm.endsWhen) {
        try {
            const node = parseFeel(end.rule);
            bind(node, `endsWhen ${end.name}`, null, 'E8');
            endsWhen.push({ name: end.name, node });
        } catch (e) {
            if (!(e instanceof FeelError)) throw e;
            errors.push(at('E8', `endsWhen ${end.name}: ${e.message}`));
        }
    }

    for (const type of startsWhen) {
        if (!reactions.some((r) => r.eventType === type)) {
            warnings.push(at('W1', `start event ${type} has no reaction`));
        }
    }
    for (const t of timerNames) {
        if (!armed.has(t) || !handled.has(t)) warnings.push(at('W2', `timer "${t}" is never armed or never handled`));
    }
    for (const r of reactions) {
        for (const e of r.emits) {
            if (e.aggregate.stateMachine === null) {
                warnings.push(at('W3', `"${e.command.name}" may apply twice: its aggregate has no state machine`));
            }
        }
    }
    const hasCorrelationProperty = stateFields.includes(pm.correlationField);
    if (!hasCorrelationProperty) warnings.push(at('W4', `the state does not declare "${pm.correlationField}"`));

    const stateDefaults = Object.fromEntries(pm.state.fields.map((f) => [f.name, f.hasDefault ? f.default_ : null]));

    return {
        plan: {
            name: pm.name,
            correlationField: pm.correlationField,
            stateDefaults,
            hasCorrelationProperty,
            feed: [...feed.values()],
            startsWhen,
            endsWhen,
            timers: pm.timers.map((t) => ({ name: t.name, after: t.after, at: t.at })),
            reactions,
        },
        errors,
        warnings,
    };
};
