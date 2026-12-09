import { checkFeel, FeelError, type FeelNode, type FeelScope, parseFeel, scopeOf, type Wanted } from '../feel/feel.ts';
import { colonAt, splitTopLevel } from '../feel/mapping.ts';
import type { Aggregate, Command, Event, EventRef, Model, ProcessManager } from './types.ts';

/** A process manager (0006) resolved for code generation. */

export type EmitValue =
    | { kind: 'null' }
    | { kind: 'map'; fields: Map<string, FeelNode> }
    | { kind: 'if'; condition: FeelNode; then: EmitValue; else: EmitValue };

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

/** Where the `then` and the `else` of a leading `if` stand, past the nested ones and the texts. */
const branches = (source: string): { then: number; else: number } => {
    const open: ('if' | 'then' | 'else')[] = [];
    const found = { then: -1, else: -1 };
    let depth = 0;
    for (const match of source.matchAll(/"[^"]*"|[([{]|[)\]}]|[A-Za-z_][A-Za-z0-9_]*/g)) {
        const word = match[0];
        if ('([{'.includes(word)) depth++;
        else if (')]}'.includes(word)) depth--;
        else if (depth > 0) continue;
        else if (word === 'if') open.push('if');
        else if (word === 'then' || word === 'else') {
            const before = word === 'then' ? 'if' : 'then';
            while (open.length > 0 && open[open.length - 1] !== before) open.pop();
            if (open.length === 0) break;
            open[open.length - 1] = word;
            if (open.length === 1) found[word] = match.index;
        }
    }
    if (found.then < 0 || found.else < found.then) throw new FeelError('"if" needs "then" and "else"');
    return found;
};

/** A payload, `null` for no command, or `if` over both, at any depth (0006 section 1). */
const emitValue = (source: string): EmitValue => {
    const s = source.trim();
    if (s === 'null') return { kind: 'null' };
    if (s.startsWith('{')) return { kind: 'map', fields: fieldsOf(s) };
    if (!/^if\b/.test(s)) throw new FeelError('an emit value is a context, null, or "if c then ... else ..." of both');
    const at = branches(s);
    return {
        kind: 'if',
        condition: parseFeel(s.slice(2, at.then)),
        then: emitValue(s.slice(at.then + 4, at.else)),
        else: emitValue(s.slice(at.else + 4)),
    };
};

/** The state a command leaves its aggregate in, when its machine says so. */
const admittedAgain = (aggregate: Aggregate, command: Command): boolean => {
    const machine = aggregate.stateMachine;
    if (machine === null) return true;
    const from = machine.admittedIn(command.name);
    return command.publishes.reduce(
        (states, event) => {
            const to = machine.transitionTarget(event);
            return to === null ? states : [to];
        },
        from,
    ).some((state) => from.includes(state));
};

/** Resolves a process manager and runs the 0006 validation (E1 to E8, W1 to W4). Prose ones get no plan. */
export const planProcessManager = (pm: ProcessManager, model: Model): PmResult => {
    const errors: string[] = [];
    const warnings: string[] = [];
    const at = (code: string, message: string) => `0006 ${code}: process manager "${pm.name}": ${message}`;
    if (!pm.feel) {
        warnings.push(at('W5', 'its rules are prose, so it is not compiled'));
        return { plan: null, errors, warnings };
    }
    if (pm.deliveryGuarantee !== 'at-least-once' || pm.idempotencyOwner !== 'self') {
        errors.push(at('E9', 'only deliveryGuarantee at-least-once with idempotency.owner self is compiled'));
    }
    if (pm.correlationSource !== 'event-field') errors.push(at('E9', 'only correlatedBy.source event-field is known'));

    const stateFields = pm.state.fields.map((f) => f.name);
    const stateTypes = scopeOf(pm.state);
    const feed = new Map<string, Event>();
    const resolve = (ref: EventRef): Event | null => {
        const event = model.event(ref);
        if (event === null) {
            errors.push(at('E1', `event "${ref.event}" does not exist`));
            return null;
        }
        if (!event.data.has(pm.correlationField)) {
            errors.push(at('E1', `"${pm.correlationField}" is not a data property of "${event.name}"`));
        } else if (!event.data.field(pm.correlationField)!.required) {
            errors.push(at('E1', `"${pm.correlationField}" is not required in "${event.name}"`));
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

    /** The names of a rule: the state, and the event where one triggers it. */
    const scope = (event: Event | null, of = stateTypes): FeelScope => ({
        state: { is: 'object', of },
        ...(event === null ? {} : { event: { is: 'object', of: scopeOf(event.data) } }),
    });
    const read: { node: FeelNode; where: string; event: Event | null }[] = [];
    const bind = (node: FeelNode, where: string, event: Event | null, code: string, wanted: Wanted) => {
        read.push({ node, where, event });
        for (const message of checkFeel(node, scope(event), wanted)) {
            // A name that is not there has its own code; what a rule gives belongs to the rule.
            const names = code === 'E5' && message.startsWith('unknown field');
            errors.push(at(names ? 'E7' : code, `${where}: ${message}`));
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
                    bind(plan.condition, `${where}: condition`, event, 'E5', 'predicate');
                } else if (key === 'set') {
                    plan.set = fieldsOf(value);
                    for (const [prop, node] of plan.set) {
                        if (!stateFields.includes(prop)) {
                            errors.push(at('E5', `${where}: set names "${prop}", not a state property`));
                        }
                        bind(node, `${where}: set ${prop}`, event, 'E7', stateTypes[prop] ?? 'value');
                    }
                } else if (key === 'emit') {
                    const emit = parseContext(value);
                    const declared = reaction.emits.map((c) => c.command);
                    if ([...emit.keys()].sort().join() !== [...declared].sort().join()) {
                        errors.push(at('E6', `${where}: emit keys are not exactly the emits commands`));
                    }
                    for (const ref of reaction.emits) {
                        const target = model.command(ref);
                        const source = emit.get(ref.command);
                        if (target === null) {
                            errors.push(at('E6', `${where}: command "${ref.command}" does not exist`));
                        }
                        if (target === null || source === undefined) continue;
                        const { aggregate, command } = target;
                        const types = scopeOf(command.data);
                        const judge = (value: EmitValue): void => {
                            if (value.kind === 'null') return;
                            if (value.kind === 'if') {
                                bind(value.condition, `${where}: emit ${command.name}`, event, 'E7', 'predicate');
                                judge(value.then);
                                judge(value.else);
                                return;
                            }
                            for (const [field, node] of value.fields) {
                                if (!command.data.has(field)) {
                                    errors.push(at('E6', `${where}: "${field}" is not a field of "${command.name}"`));
                                }
                                bind(node, `${where}: ${command.name}.${field}`, event, 'E7', types[field] ?? 'value');
                            }
                            for (const f of command.data) {
                                if (f.required && !f.hasDefault && !value.fields.has(f.name)) {
                                    errors.push(at('E6', `${where}: "${command.name}" needs "${f.name}"`));
                                }
                            }
                        };
                        const v = emitValue(source);
                        judge(v);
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
        if (reaction.emits.length > 0 && !entries.has('emit')) {
            const names = reaction.emits.map((c) => `"${c.command}"`).join(', ');
            errors.push(at('E6', `${where}: the rule has no emit entry for ${names}`));
        }
        reactions.push(plan);
    }

    const endsWhen: { name: string; node: FeelNode }[] = [];
    for (const end of pm.endsWhen) {
        try {
            const node = parseFeel(end.rule);
            bind(node, `endsWhen ${end.name}`, null, 'E8', 'predicate');
            endsWhen.push({ name: end.name, node });
        } catch (e) {
            if (!(e instanceof FeelError)) throw e;
            errors.push(at('E8', `endsWhen ${end.name}: ${e.message}`));
        }
    }

    const set = new Set([pm.correlationField, ...reactions.flatMap((r) => [...r.set.keys()])]);
    for (const { name } of pm.state.fields.filter((f) => !f.hasDefault && !set.has(f.name))) {
        const { [name]: _unset, ...others } = stateTypes;
        const isRead = ({ node, event }: typeof read[number]): boolean =>
            checkFeel(node, scope(event), 'value').length === 0 &&
            // A check leaves what it found in the node, so this one gets a copy.
            checkFeel(structuredClone(node), scope(event, others), 'value').length > 0;
        const places = [
            ...read.filter(isRead).map((r) => r.where),
            ...pm.timers.filter((t) => t.at === name).map((t) => `timer "${t.name}"`),
        ];
        for (const where of new Set(places)) {
            errors.push(at('E10', `${where}: no reaction sets "${name}" and it has no default`));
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
            // A repeated create meets its own stream, so the store refuses it.
            if (e.command.lifecycle === 'create') continue;
            if (e.aggregate.stateMachine === null) {
                warnings.push(at('W3', `"${e.command.name}" may apply twice: its aggregate has no state machine`));
            } else if (admittedAgain(e.aggregate, e.command)) {
                warnings.push(at('W3', `"${e.command.name}" may apply twice: its own target state admits it again`));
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
