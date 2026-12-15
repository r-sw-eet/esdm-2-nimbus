// The lints of model versioning (0018, R17-104, R17-105): the documents' own shape, the steps against the shapes
// before them, and the model against the lock file. A model without `versions` documents gets no 0018 code.

import { compileFeel } from '../../adapter/nimbus/feelTs.ts';
import type { Findings, Model } from '../../model/types.ts';
import type { V06Lint } from '../v06Rules.ts';
import {
    type ApiVersions,
    type EventVersions,
    parseStepExpression,
    readModelOf,
    type Shape,
    shapeOf,
    type Step,
    usesVersions,
    versionsPlan,
} from './versionsPlan.ts';

/** A field of a shape while steps run over it; `*` is a value no step can tell (an added field's class). */
interface Slot {
    type: string;
    dataClass: string;
    required: boolean | '*';
}

type Slots = Map<string, Slot>;

const UNKNOWN = '*';

const slotsOf = (shape: Shape): Slots =>
    new Map(
        Object.entries(shape.properties).map(([name, p]) => [name, {
            type: String(p['type'] ?? UNKNOWN),
            dataClass: String(p['x-data-class'] ?? UNKNOWN),
            required: (shape.required ?? []).includes(name),
        }]),
    );

/** Whether an expression is one 0002 expression over the one root `root`; the parser's or compiler's text if not. */
export const expressionProblem = (source: string, root: 'data' | 'row'): string | null => {
    try {
        compileFeel(parseStepExpression(source).node, (name) => name === root ? root : undefined);
        return null;
    } catch (error) {
        return (error as Error).message;
    }
};

/** The JSON type a value expression answers when it shows, else `*`. */
const answerType = (source: string): string => {
    try {
        const { convert, node } = parseStepExpression(source);
        if (convert !== null) return convert;
        if (node.t === 'str') return 'string';
        if (node.t === 'num') return 'number';
        if (node.t === 'bool') return 'boolean';
    } catch {
        // E6 names a broken expression.
    }
    return UNKNOWN;
};

const sameType = (derived: string, model: string): boolean =>
    derived === UNKNOWN || derived === model || (derived === 'number' && model === 'integer');

/** Runs steps over slots; each name a step does not find goes to `problems`. */
const runSteps = (slots: Slots, steps: readonly Step[], problems: string[]): Slots => {
    const out = new Map(slots);
    for (const step of steps) {
        if (step.op === 'rename') {
            const slot = out.get(step.from);
            if (slot === undefined) problems.push(`rename names ${step.from}, which the older shape does not have`);
            else if (out.has(step.to)) problems.push(`rename onto ${step.to}, which exists`);
            else {
                out.delete(step.from);
                out.set(step.to, slot);
            }
        } else if (step.op === 'add') {
            out.set(step.field, { type: answerType(step.value), dataClass: UNKNOWN, required: UNKNOWN });
        } else if (step.op === 'remove') {
            if (!out.delete(step.field)) {
                problems.push(`remove names ${step.field}, which the older shape does not have`);
            }
        } else if (step.op === 'convert') {
            const slot = out.get(step.field);
            if (slot === undefined) problems.push(`convert names ${step.field}, which the older shape does not have`);
            else out.set(step.field, { ...slot, type: step.type });
        }
    }
    return out;
};

/** Undoes steps from the newer slots to the older ones, newest step first; a type a step hides becomes `*`. */
const undoSteps = (slots: Slots, steps: readonly Step[], problems: string[]): Slots => {
    const out = new Map(slots);
    for (const step of [...steps].reverse()) {
        if (step.op === 'rename') {
            const slot = out.get(step.to);
            if (slot === undefined) problems.push(`rename names ${step.to}, which the newer shape does not have`);
            else if (out.has(step.from)) problems.push(`rename onto ${step.to}, which exists`);
            else {
                out.delete(step.to);
                out.set(step.from, slot);
            }
        } else if (step.op === 'add') {
            if (!out.delete(step.field)) problems.push(`add names ${step.field}, which the newer shape does not have`);
        } else if (step.op === 'remove') {
            out.set(step.field, { type: UNKNOWN, dataClass: UNKNOWN, required: UNKNOWN });
        } else if (step.op === 'convert') {
            const slot = out.get(step.field);
            if (slot === undefined) problems.push(`convert names ${step.field}, which the newer shape does not have`);
            else out.set(step.field, { ...slot, type: UNKNOWN });
        }
    }
    return out;
};

/** What a derived shape and the model's differ in: E4 when not empty (data classes are E7 and W3). */
const differences = (derived: Slots, model: Slots): string[] => {
    const out: string[] = [];
    for (const name of model.keys()) if (!derived.has(name)) out.push(`${name} is missing`);
    for (const [name, slot] of derived) {
        const want = model.get(name);
        if (want === undefined) out.push(`${name} is left over`);
        else if (!sameType(slot.type, want.type)) out.push(`${name} is ${slot.type} instead of ${want.type}`);
        else if (slot.required !== UNKNOWN && slot.required !== want.required) {
            out.push(`${name} is ${slot.required ? '' : 'not '}required`);
        }
    }
    return out;
};

const LIMIT_KEYS = ['enum', 'minimum', 'maximum', 'maxLength'];

const narrower = (key: string, was: unknown, is: unknown): boolean => {
    if (was === undefined) return true;
    if (key === 'enum') return !(is as unknown[]).every((v) => (was as unknown[]).includes(v));
    return key === 'minimum' ? Number(is) > Number(was) : Number(is) < Number(was);
};

/** R17-104: what of the model breaks a client or a reader of the locked shape (E3). */
const breaking = (locked: Shape, model: Shape): string[] => {
    const out: string[] = [];
    for (const [name, p] of Object.entries(locked.properties)) {
        const now = model.properties[name];
        if (now === undefined) out.push(`${name} is gone`);
        else if (now['type'] !== p['type']) out.push(`${name} is ${now['type']} instead of ${p['type']}`);
        else {
            for (const key of LIMIT_KEYS) {
                if (now[key] === undefined || JSON.stringify(p[key]) === JSON.stringify(now[key])) continue;
                if (narrower(key, p[key], now[key])) out.push(`${name} has a narrower ${key}`);
            }
        }
    }
    const lockedRequired = new Set(locked.required ?? []);
    for (const name of model.required ?? []) if (!lockedRequired.has(name)) out.push(`${name} is newly required`);
    return out;
};

const shapeRecord = (value: unknown): Shape | null => {
    const v = value as Shape | null;
    return v !== null && typeof v === 'object' && v.properties !== null && typeof v.properties === 'object' ? v : null;
};

/** The locked versions of an event under its name and every `was` name: version to shape. */
const lockedEvent = (lock: Record<string, unknown>, names: string[]): Map<number, Shape> => {
    const out = new Map<number, Shape>();
    const events = (lock['events'] ?? {}) as Record<string, Record<string, unknown>>;
    for (const name of names) {
        for (const [version, shape] of Object.entries(events[name] ?? {})) {
            const s = shapeRecord(shape);
            if (s !== null && /^\d+$/.test(version)) out.set(Number(version), s);
        }
    }
    return out;
};

/** The locked versions of one part (`body`, `parameters`, `row`) of a door. */
const lockedDoor = (lock: Record<string, unknown>, door: string, part: string): Map<number, Shape> => {
    const out = new Map<number, Shape>();
    const api = (lock['api'] ?? {}) as Record<string, Record<string, Record<string, unknown>>>;
    for (const [version, byDoor] of Object.entries(api)) {
        const s = shapeRecord(byDoor?.[door]?.[part]);
        if (s !== null && /^\d+$/.test(version)) out.set(Number(version), s);
    }
    return out;
};

/** The shapes of every door of the model: a command's `body`, a query's `parameters` and `row`. */
export const doorShapes = (model: Model): Map<string, Record<string, Shape>> => {
    const out = new Map<string, Record<string, Shape>>();
    for (const door of model.doors()) {
        if (door.kind === 'command') out.set(door.command.name, { body: shapeOf(door.command.data, true) });
        else {
            const readModel = readModelOf(model, door.query);
            out.set(door.query.name, {
                parameters: shapeOf(door.query.parameters, false),
                ...(readModel === null ? {} : { row: shapeOf(readModel.columns, false) }),
            });
        }
    }
    return out;
};

/** The current shape of every event of the model, by its name. */
export const eventShapes = (model: Model): Map<string, Shape> =>
    new Map(model.aggregates().flatMap((a) => a.events.map((e) => [e.name, shapeOf(e.data, true)] as const)));

const RANK: Record<string, number> = { none: 0, personal: 1, secret: 2 };

/** E7 and W3 between an older and a newer slot of the same field. */
const classChange = (where: string, name: string, older: Slot, newer: Slot, findings: Findings): void => {
    if (older.dataClass === UNKNOWN || newer.dataClass === UNKNOWN || older.dataClass === newer.dataClass) return;
    if ((RANK[newer.dataClass] ?? 0) < (RANK[older.dataClass] ?? 0)) {
        findings.errors.push(`0018-E7: ${where}: ${name} goes from ${older.dataClass} to ${newer.dataClass}`);
    } else if (newer.dataClass === 'personal') {
        findings.warnings.push(`0018-W3: ${where}: ${name} becomes personal; its older values stay in the event store`);
    }
};

/** The checks of one chain against the lock (E3, E4, E5, E6, E7, W3). */
const checkChain = (
    where: string,
    locked: Map<number, Shape>,
    current: number,
    steps: Map<number, Step[]>,
    model: Shape,
    findings: Findings,
): void => {
    if (locked.size === 0) return;
    const newest = Math.max(...locked.keys());
    // An event has steps for every version; a door has them only for the versions that changed it.
    for (const version of where.startsWith('api ') ? [] : locked.keys()) {
        if (version >= 2 && version <= current && !steps.has(version)) {
            findings.errors.push(`0018-E5: ${where}: version ${version} is locked and has no steps any more`);
        }
    }
    if (current < newest) {
        findings.errors.push(`0018-E5: ${where}: version ${newest} is locked, the model is at ${current}`);
        return;
    }
    const lockedShape = locked.get(newest)!;
    if (current === newest) {
        const broken = breaking(lockedShape, model);
        if (broken.length > 0) {
            findings.errors.push(`0018-E3: ${where}: a breaking change without a new version (${broken.join(', ')})`);
        }
        for (const [name, slot] of slotsOf(lockedShape)) {
            const want = slotsOf(model).get(name);
            if (want !== undefined) classChange(where, name, slot, want, findings);
        }
        return;
    }
    const problems: string[] = [];
    let slots = slotsOf(lockedShape);
    for (let version = newest + 1; version <= current; version++) {
        slots = runSteps(slots, steps.get(version) ?? [], problems);
    }
    for (const problem of problems) findings.errors.push(`0018-E6: ${where}: ${problem}`);
    const modelSlots = slotsOf(model);
    const diff = differences(slots, modelSlots);
    if (diff.length > 0) {
        findings.errors.push(
            `0018-E4: ${where}: the steps from version ${newest} do not give the model (${diff.join(', ')})`,
        );
    }
    // A slot keeps the class of its locked field through a rename.
    for (const [name, slot] of slots) {
        const want = modelSlots.get(name);
        if (want !== undefined) classChange(where, name, slot, want, findings);
    }
};

/** E2 and E6 of the steps themselves: versions in range, expressions over their root, `back` on a query. */
const checkSteps = (where: string, steps: Map<number, Step[]>, current: number, findings: Findings, query: boolean) => {
    for (const [version, list] of steps) {
        if (version < 2 || version > current) {
            findings.errors.push(`0018-E2: ${where}: steps of version ${version}, outside 2 to ${current}`);
        }
        for (const step of list) {
            const at = `${where} version ${version}`;
            if (step.op === 'add' || step.op === 'convert') {
                const problem = expressionProblem(step.value, 'data');
                if (problem !== null) findings.errors.push(`0018-E6: ${at}: ${step.op} ${step.field}: ${problem}`);
            }
            if (step.op === 'remove' || step.op === 'convert') {
                if (step.back !== null) {
                    const problem = expressionProblem(step.back, 'row');
                    if (problem !== null) findings.errors.push(`0018-E6: ${at}: back of ${step.field}: ${problem}`);
                } else if (query) {
                    findings.errors.push(`0018-E6: ${at}: a query's ${step.op} of ${step.field} needs back`);
                }
            }
            if (step.op === 'was' && query) findings.errors.push(`0018-E6: ${at}: was is for events only`);
        }
    }
};

/** E6 and E7 that the model's own shape shows: names the steps do not find, a step on a secret other than rename. */
const checkAgainstModel = (where: string, model: Shape, steps: Map<number, Step[]>, current: number, f: Findings) => {
    const problems: string[] = [];
    let slots = slotsOf(model);
    for (let version = current; version >= 2; version--) slots = undoSteps(slots, steps.get(version) ?? [], problems);
    for (const problem of new Set(problems)) f.errors.push(`0018-E6: ${where}: ${problem}`);
    const secrets = new Set(
        Object.entries(model.properties).filter(([, p]) => p['x-data-class'] === 'secret').map(([n]) => n),
    );
    for (const [version, list] of steps) {
        for (const step of list) {
            const field = step.op === 'rename' || step.op === 'was' ? null : step.field;
            if (field !== null && secrets.has(field)) {
                f.errors.push(`0018-E7: ${where} version ${version}: ${field} is secret and may only be renamed`);
            }
        }
    }
};

const merged = (a: Shape | undefined, b: Shape | undefined): Shape => ({
    type: 'object',
    properties: { ...(a?.properties ?? {}), ...(b?.properties ?? {}) },
});

/** The steps of a query door that name a field of one of its parts (parameters or row). */
const stepsOfPart = (steps: Map<number, Step[]> | undefined, shape: Shape): Map<number, Step[]> => {
    const out = new Map<number, Step[]>();
    const names = new Set(Object.keys(shape.properties));
    for (const [version, list] of steps ?? []) {
        out.set(
            version,
            list.filter((s) =>
                s.op === 'rename' ? names.has(s.to) || names.has(s.from) : s.op !== 'was' && names.has(s.field)
            ),
        );
    }
    return out;
};

const today = (): string => new Date().toISOString().slice(0, 10);

const checkApi = (model: Model, api: ApiVersions, findings: Findings) => {
    const doors = doorShapes(model);
    for (const [version, dates] of api.versions) {
        const at = `${api.document} version ${version}`;
        if (version >= api.current) {
            findings.errors.push(`0018-E2: ${at}: an older version is not below the current one ${api.current}`);
        }
        if (dates.deprecated === null) findings.warnings.push(`0018-W1: ${at} has no deprecated date: served forever`);
        if (dates.deprecated !== null && dates.sunset !== null && dates.sunset <= dates.deprecated) {
            findings.errors.push(`0018-E8: ${at}: sunset ${dates.sunset} is not after deprecated ${dates.deprecated}`);
        }
    }
    const served = [...api.versions].filter(([, d]) => d.sunset === null || d.sunset > today()).map(([v]) => v);
    for (const [door, steps] of api.doors) {
        const shapes = doors.get(door);
        const where = `${api.document} door ${door}`;
        if (shapes === undefined) {
            findings.errors.push(`0018-E1: ${where}: no command or query of that name`);
            continue;
        }
        const query = shapes['body'] === undefined;
        checkSteps(where, steps, api.current, findings, query);
        for (const version of steps.keys()) {
            if (!served.some((v) => v < version)) {
                findings.warnings.push(`0018-W2: ${where}: the steps of version ${version} serve no version any more`);
            }
        }
        // A step of a query names a parameter, a row field, or both.
        const own = query ? merged(shapes['parameters'], shapes['row']) : shapes['body'];
        checkAgainstModel(where, own, steps, api.current, findings);
    }
};

/** The lock checks of every door's parts, with the API's steps or none (an app without an `api` document). */
const checkDoorLocks = (model: Model, api: ApiVersions | null, lock: Record<string, unknown>, findings: Findings) => {
    for (const [door, shapes] of doorShapes(model)) {
        for (const [part, shape] of Object.entries(shapes)) {
            const all = api?.doors.get(door);
            const steps = part === 'body' ? all ?? new Map() : stepsOfPart(all, shape);
            checkChain(
                `api door ${door} ${part}`,
                lockedDoor(lock, door, part),
                api?.current ?? 1,
                steps,
                shape,
                findings,
            );
        }
    }
};

const checkEvent = (
    model: Model,
    event: EventVersions,
    all: EventVersions[],
    lock: Record<string, unknown> | null,
    f: Findings,
): void => {
    const where = `${event.document} event ${event.event}`;
    const found = event.aggregate?.event(event.event) ?? null;
    if (found === null) {
        f.errors.push(`0018-E1: ${where}: no event of that name in the scope`);
        return;
    }
    if (all.findIndex((e) => e.event === event.event) !== all.indexOf(event)) {
        f.errors.push(`0018-E1: ${where}: a second versions document names the event`);
    }
    for (let version = 2; version <= event.current; version++) {
        if (!event.steps.has(version)) f.errors.push(`0018-E2: ${where}: no steps for version ${version}`);
    }
    checkSteps(where, event.steps, event.current, f, false);
    const names = new Set(model.aggregates().flatMap((a) => a.events.map((e) => e.name)));
    for (const was of event.was) {
        if (names.has(was)) f.errors.push(`0018-E8: ${where}: was names ${was}, a current event`);
    }
    const shape = shapeOf(found.data, true);
    checkAgainstModel(where, shape, event.steps, event.current, f);
    if (lock !== null) {
        checkChain(where, lockedEvent(lock, [event.event, ...event.was]), event.current, event.steps, shape, f);
    }
};

/** R17-105: every 0018 code of a model; nothing for a model without `versions` documents. */
export const versionsFindings = (model: Model): Findings => {
    const findings: Findings = { errors: [], warnings: [] };
    if (!usesVersions(model)) return findings;
    const plan = versionsPlan(model);
    findings.errors.push(...plan.errors);
    const raw = model.v06.versionsLock;
    const lock = raw !== null && typeof raw === 'object' ? raw as Record<string, unknown> : null;
    for (const event of plan.events) checkEvent(model, event, plan.events, lock, findings);
    if (plan.api !== null) checkApi(model, plan.api, findings);
    if (lock !== null) {
        // An event without a versions document is version 1: its locked shapes are a chain as well.
        const versioned = new Set(plan.events.flatMap((e) => [e.event, ...e.was]));
        for (const [name, shape] of eventShapes(model)) {
            if (!versioned.has(name)) {
                checkChain(`event ${name}`, lockedEvent(lock, [name]), 1, new Map(), shape, findings);
            }
        }
        checkDoorLocks(model, plan.api, lock, findings);
    }
    return { errors: [...new Set(findings.errors)], warnings: [...new Set(findings.warnings)] };
};

export const versionsLint: V06Lint = {
    findings: versionsFindings,
    placement: () => [],
};
