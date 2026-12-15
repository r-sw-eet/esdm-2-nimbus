// The lints of the 0.5 drafts (R16-4): rate limits and the challenge (1002 E1 to E5, W1, W2), the audit log (0003
// E10 to E12, W4, W5), the second factor and passkeys (0004 E15 to E17), open doors (0004 W4, W5, R16-46) and the
// back-channel logout (0011 E8, E9).

import { type FeelScope, readFeel } from '../feel/feel.ts';
import { CALLER } from '../model/callers.ts';
import { ANNOTATION, ANONYMOUS_ACTOR, flag, parseRateBurst, parseRateKey, parseRateLimit } from '../model/marks.ts';
import type { Aggregate, Command, Door, Findings, Model, RateMarks } from '../model/types.ts';
import { planWiring } from '../model/wiring.ts';
import { namesOf, objectOf } from './accessRules.ts';

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Rec : {});

interface DoorView {
    kind: 'command' | 'query';
    name: string;
    at: string;
    door: Door;
    annotations: Record<string, string>;
    command: Command | null;
    aggregate: Aggregate | null;
}

const doorViews = (model: Model): DoorView[] =>
    model.doors().map((d) =>
        d.kind === 'command'
            ? {
                kind: 'command',
                name: d.command.name,
                at: `command "${d.command.name}"`,
                door: d.command.door,
                annotations: d.command.annotations,
                command: d.command,
                aggregate: d.aggregate,
            }
            : {
                kind: 'query',
                name: d.query.name,
                at: `query "${d.query.name}"`,
                door: d.query.door,
                annotations: d.query.annotations,
                command: null,
                aggregate: null,
            }
    );

/** 1002 E1 to E3 over the three rate annotations of one document. */
const rateMarkErrors = (at: string, rate: RateMarks, domainLimit: boolean, isDomain: boolean): string[] => {
    const errors: string[] = [];
    if (rate.limit !== null && parseRateLimit(rate.limit) === null) {
        errors.push(
            `1002-E1: ${at}: rate-limit "${rate.limit}" is no <count>/<window> with a whole count of at least 1 ` +
                'and a window of 1s, 1m, 1h, 1d',
        );
    }
    if (rate.burst !== null && parseRateBurst(rate.burst) === null) {
        errors.push(`1002-E2: ${at}: rate-burst "${rate.burst}" is no whole number of at least 1`);
    } else if (rate.burst !== null && rate.limit === null && (isDomain || !domainLimit)) {
        errors.push(`1002-E2: ${at}: rate-burst without rate-limit on the same document or the domain`);
    }
    if (rate.key !== null && parseRateKey(rate.key) === null) {
        errors.push(`1002-E3: ${at}: rate-key "${rate.key}" names something other than caller, tenant, address`);
    }
    return errors;
};

/** The settings file's door entries and default, as far as the lint needs them (R16-9). */
const settingsOf = (model: Model): { default: boolean; doors: Rec } => {
    const root = rec(model.rateLimits.raw?.['rate-limits']);
    return { default: root['default'] != null, doors: rec(root['doors']) };
};

/** Whether the bare origin is allowed by 0004-E17: `https`, or `http://localhost` (dev mode, checked at boot). */
const passkeyOriginIssue = (origin: unknown): string | null => {
    if (typeof origin !== 'string') return 'is no text';
    let url: URL;
    try {
        url = new URL(origin);
    } catch {
        return 'is no URL';
    }
    if (url.origin !== origin) return 'is no bare origin (scheme, host and port only)';
    if (url.protocol === 'https:') return null;
    if (url.protocol === 'http:' && url.hostname === 'localhost') return null;
    return 'is not https (only http://localhost, in dev mode)';
};

/** The events that end a record: a forget, an `endEvents` entry, or an event leading into a final state (R16-46). */
const endingEvents = (aggregate: Aggregate): Set<string> => {
    const ends = new Set<string>();
    for (const field of aggregate.state.fields) for (const e of field.customFields?.endEvents ?? []) ends.add(e);
    const machine = aggregate.stateMachine;
    if (machine !== null) {
        const finals = new Set(machine.states.filter((s) => s.final).map((s) => s.name));
        for (const t of machine.transitions.filter((t) => finals.has(t.to))) ends.add(t.event);
    }
    return ends;
};

/** The commands some reaction, process manager, inbound route or timer sends: they have a caller of their own. */
const calledCommands = (model: Model): Set<string> => {
    const out = new Set<string>();
    const key = (context: string, aggregate: string, command: string) => `${context}/${aggregate}/${command}`;
    for (const policy of model.policies) {
        for (const c of policy.emits) out.add(key(c.boundedContext, c.aggregate, c.command));
    }
    for (const pm of model.processManagers) {
        for (const reaction of pm.reactions) {
            for (const c of reaction.emits) out.add(key(c.boundedContext, c.aggregate, c.command));
        }
    }
    for (const route of planWiring(model).plan?.routes ?? []) {
        out.add(key(route.command.boundedContext, route.command.aggregate, route.command.name));
    }
    return out;
};

export const v05Findings = (model: Model): Findings => {
    const errors: string[] = [];
    const warnings: string[] = [];
    const views = doorViews(model);
    const domainAt = `domain "${model.domain}"`;
    const domainLimit = model.rate.limit !== null;
    const actorNames = model.actors.map((a) => a.name);
    const raw = rec(model.auth.raw?.['auth']);
    const mode = ['key', 'issuer', 'issue'].find((m) => raw[m] != null) ?? null;

    // ---- 1002: rate annotations and the challenge ----
    errors.push(...rateMarkErrors(domainAt, model.rate, domainLimit, true));
    const settings = settingsOf(model);
    const limited = (v: DoorView): boolean =>
        v.door.rate.limit !== null || domainLimit || settings.default ||
        rec(settings.doors[v.name])['limit'] != null && rec(settings.doors[v.name])['limit'] !== 'off';
    const usesLimits = domainLimit || settings.default || views.some(limited);
    for (const v of views) {
        errors.push(...rateMarkErrors(v.at, v.door.rate, domainLimit, false));
        const challenge = v.annotations[ANNOTATION.challenge];
        if (challenge !== undefined && flag(challenge) === null) {
            errors.push(`1002-E5: ${v.at}: challenge is "${challenge}", not "true" or "false"`);
        } else if (v.door.challenge && v.door.actors !== null) {
            errors.push(`1002-E5: ${v.at}: challenge on a door that needs a token; only open doors take one`);
        }
        if (v.kind === 'command' && v.door.actors === null && usesLimits && !limited(v)) {
            warnings.push(`1002-W1: ${v.at}: a public command without a rate limit, while the model limits others`);
        }
        const key = parseRateKey(v.door.rate.key ?? model.rate.key) ?? [];
        if (v.door.actors === null && key.includes('tenant') && limited(v)) {
            warnings.push(
                `1002-W2: ${v.at}: rate-key tenant on a door anonymous callers use; they share one bucket by address`,
            );
        }
    }

    // ---- 0004: second factor, passkeys, open doors ----
    const factorRule = rec(raw['claims'])['factor'];
    for (const v of views) {
        const value = v.annotations[ANNOTATION.needsFactor];
        if (value !== undefined && flag(value) === null) {
            errors.push(`0004-E15: ${v.at}: needs-factor is "${value}", not "true" or "false"`);
        } else if (v.door.needsFactor && v.door.actors === null) {
            errors.push(`0004-E15: ${v.at}: needs-factor on a public door; only a door with a token can show a factor`);
        } else if (v.door.needsFactor && (mode === 'key' || mode === 'issuer') && factorRule == null) {
            errors.push(
                `0004-E16: ${v.at}: needs-factor while auth.yaml (${mode}) has no claims.factor; ` +
                    'name the amr or acr values the provider sets',
            );
        }
    }
    if (factorRule != null) {
        const rule = rec(factorRule);
        const keys = Object.keys(rule);
        const list = rule[keys[0]];
        if (
            keys.length !== 1 || !['amr', 'acr'].includes(keys[0]) || !Array.isArray(list) || list.length === 0 ||
            list.some((x) => typeof x !== 'string' || x === '')
        ) {
            errors.push('0004-E5: auth.yaml: claims.factor is {amr: [values]} or {acr: [values]}, one of them');
        }
    }
    const passkeys = rec(raw['issue'])['passkeys'];
    if (passkeys != null) {
        const p = rec(passkeys);
        if (typeof p['rpId'] !== 'string' || p['rpId'] === '') {
            errors.push('0004-E17: auth.yaml: issue.passkeys has no rpId');
        }
        const origins = p['origins'];
        if (!Array.isArray(origins) || origins.length === 0) {
            errors.push('0004-E17: auth.yaml: issue.passkeys has no origins');
        } else {
            for (const origin of origins) {
                const issue = passkeyOriginIssue(origin);
                if (issue !== null) errors.push(`0004-E17: auth.yaml: issue.passkeys origin "${origin}" ${issue}`);
            }
        }
    }

    // R16-46: only a model that uses 0004 is warned about its open doors; in any other model every door is open.
    const uses0004 = actorNames.length > 0 || views.some((v) => v.door.actors !== null || v.door.openOnPurpose);
    const called = calledCommands(model);
    for (const v of views.filter((v) => v.command !== null)) {
        const command = v.command!;
        const aggregate = v.aggregate!;
        const ends = endingEvents(aggregate);
        const endsRecord = command.forget || command.publishes.some((e) => ends.has(e));
        const everyone = v.door.actors !== null && actorNames.length > 0 &&
            actorNames.every((a) => v.door.actors!.includes(a)) && v.door.access === null;
        if (uses0004 && endsRecord && (v.door.actors === null || everyone)) {
            warnings.push(
                `0004-W4: ${v.at}: it ends a record and ${
                    v.door.actors === null
                        ? 'is public'
                        : 'every actor of the domain may call it without an access rule'
                }`,
            );
        }
        const own = called.has(`${aggregate.boundedContext}/${aggregate.name}/${command.name}`);
        // The register command of own sign-in is open by design (R16-15).
        if (uses0004 && v.door.actors === null && !v.door.openOnPurpose && !own && command.signIn === null) {
            warnings.push(
                `0004-W5: ${v.at}: it writes events and has no actors annotation and no caller of its own; ` +
                    `list its actors, or "${ANONYMOUS_ACTOR}" when it is open on purpose`,
            );
        }
    }

    // ---- 0003: the audit log ----
    const auditActors = (at: string, what: string, actors: string[]) => {
        if (actors.length === 0 || actors.includes('*')) {
            errors.push(`0003-E10: ${at}: ${what} is "${actors.join(', ')}"; name the actors`);
            return;
        }
        for (const actor of actors.filter((a) => !actorNames.includes(a))) {
            errors.push(`0003-E10: ${at}: ${what} names "${actor}", which is no actor of the domain`);
        }
    };
    const auditRule = (at: string, what: string, text: string | null, scope: FeelScope) => {
        if (text === null) return null;
        const { node, errors: found } = readFeel(text, scope, 'predicate');
        for (const error of found) errors.push(`0003-E11: ${at}: ${what} "${text}": ${error}`);
        return node;
    };
    const subjectScope: FeelScope = { subject: { is: 'string' }, caller: CALLER };
    for (const aggregate of model.aggregates().filter((a) => a.audit !== null)) {
        const marks = aggregate.audit!;
        const at = `aggregate "${aggregate.name}"`;
        auditActors(at, 'audit', marks.actors);
        auditRule(at, 'audit-access', marks.access, { record: objectOf(aggregate.state.fields), caller: CALLER });
        auditRule(at, 'audit-personal', marks.personal, subjectScope);
        if (marks.access === null) {
            warnings.push(
                `0003-W4: ${at}: audit without audit-access; every listed reader reads every record's history`,
            );
        }
    }
    if (model.auditCallers !== null) {
        const marks = model.auditCallers;
        auditActors(domainAt, 'audit-callers', marks.actors);
        const node = auditRule(domainAt, 'audit-callers-access', marks.access, subjectScope);
        if (node !== null && !namesOf(node).includes('subject')) {
            warnings.push(
                `0003-W5: ${domainAt}: audit-callers-access does not read subject; any listed reader sees anyone's activity`,
            );
        }
    }

    // ---- 0011: the back-channel logout ----
    const logout = rec(raw['logout']);
    if (logout['backChannel'] === true) {
        if (mode !== 'issuer') {
            errors.push(
                `0011-E8: auth.yaml: logout.backChannel needs issuer mode, and the file is in ${mode ?? 'no'} mode`,
            );
        }
        if (typeof logout['clientId'] !== 'string' || logout['clientId'] === '') {
            errors.push('0011-E9: auth.yaml: logout.backChannel without logout.clientId');
        }
    }

    return { errors, warnings };
};
