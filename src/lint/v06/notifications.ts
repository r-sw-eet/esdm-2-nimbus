// The lints of Notifications (0020, R17-23, R17-48): 0020-E1 to E8 and W1 to W3, and the reading of a notification
// document and its template that the part shares with them. The codes and their owner are in ../v06Codes.ts.

import {
    checkFeel,
    type FeelNode,
    type FeelScope,
    type FeelType,
    parseFeel,
    readFeel,
    scopeOf,
} from '../../feel/feel.ts';
import { sourceOf } from '../../model/documentLoader.ts';
import { ANNOTATION } from '../../model/marks.ts';
import type { Event, Findings, Model, Query, ReadModel } from '../../model/types.ts';
import type { V06Lint } from '../v06Rules.ts';
import { readHole, splitHoles } from './mailTemplate.ts';

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Rec : {});

/** The personal channels in the order of R17-36, then the channels per tenant and per subscription. */
export const PERSONAL_CHANNELS = ['inbox', 'mail', 'push', 'host-feed'] as const;
export const CHANNELS = [...PERSONAL_CHANNELS, 'chat', 'webhook'] as const;
const RULE_KEYS = ['subject', 'actors', 'record-callers'];

/** One recipient rule as written; a rule that breaks 0020-E4 is left out. */
export type RecipientRule =
    | { kind: 'subject'; source: string }
    | { kind: 'actors'; actors: string[] }
    | { kind: 'record-callers' };

/** One channel as written: `default` and `locked`, the rest raw. */
export interface ChannelSpec {
    name: string;
    on: boolean;
    locked: boolean;
    raw: Rec;
}

/** One notification document read over the model (nothing compiled yet). */
export interface NotifyDoc {
    name: string;
    raw: Rec;
    event: Event | null;
    when: string | null;
    tenant: string | null;
    rules: RecipientRule[];
    notifyCaller: boolean;
    /** The template's key in `model.v06.notices` and its document; null when it names no file. */
    noticeFile: string | null;
    notice: Rec | null;
    channels: ChannelSpec[];
}

const dirOf = (file: string | null): string =>
    file === null || !file.includes('/') ? '' : file.replace(/\/[^/]*$/, '/');

/** A path joined and normalised (`a/./b/../c` is `a/c`). */
const joined = (dir: string, name: string): string => {
    const out: string[] = [];
    for (const part of (dir + name).split('/')) {
        if (part === '' || part === '.') continue;
        if (part === '..') out.pop();
        else out.push(part);
    }
    return out.join('/');
};

/** The notice a template value names, beside the notification document. */
const noticeOf = (model: Model, file: string | null, template: unknown): [string, Rec] | null => {
    if (typeof template !== 'string' || template === '') return null;
    const key = joined(dirOf(file), template);
    for (const name of [key, template]) {
        const doc = model.v06.notices.get(name);
        if (doc !== undefined) return [name, rec(doc)];
    }
    return null;
};

const isOn = (value: unknown): boolean => value === true || value === 'on';

/** The channels in the order of CHANNELS, then the unknown ones in file order. */
const channelsOf = (raw: Rec): ChannelSpec[] => {
    const given = rec(raw['channels']);
    const order = (name: string) => {
        const at = (CHANNELS as readonly string[]).indexOf(name);
        return at < 0 ? CHANNELS.length : at;
    };
    return Object.keys(given).sort((a, b) => order(a) - order(b)).map((name) => {
        const spec = rec(given[name]);
        return { name, on: isOn(spec['default']), locked: spec['locked'] === true, raw: spec };
    });
};

const rulesOf = (raw: Rec): RecipientRule[] => {
    const rules: RecipientRule[] = [];
    for (const item of Array.isArray(raw['recipients']) ? raw['recipients'] : []) {
        const rule = rec(item);
        const keys = Object.keys(rule);
        if (keys.length !== 1 || !RULE_KEYS.includes(keys[0])) continue;
        if (keys[0] === 'subject' && typeof rule['subject'] === 'string') {
            rules.push({ kind: 'subject', source: rule['subject'] });
        } else if (keys[0] === 'actors' && Array.isArray(rule['actors'])) {
            rules.push({ kind: 'actors', actors: rule['actors'].map(String) });
        } else if (keys[0] === 'record-callers' && rule['record-callers'] === true) {
            rules.push({ kind: 'record-callers' });
        }
    }
    return rules;
};

/** Every notification document of the model, sorted by name. */
export const notificationsOf = (model: Model): NotifyDoc[] =>
    model.v06.notifications.map((raw) => {
        const on = rec(raw['on']);
        const event = typeof on['boundedContext'] === 'string' && typeof on['aggregate'] === 'string' &&
                typeof on['event'] === 'string'
            ? model.event(
                {
                    boundedContext: on['boundedContext'],
                    aggregate: on['aggregate'],
                    event: on['event'],
                } as Parameters<Model['event']>[0],
            )
            : null;
        const notice = noticeOf(model, sourceOf(raw), raw['template']);
        return {
            name: String(raw['name'] ?? ''),
            raw,
            event,
            when: typeof raw['when'] === 'string' ? raw['when'] : null,
            tenant: typeof raw['tenant'] === 'string' ? raw['tenant'] : null,
            rules: rulesOf(raw),
            notifyCaller: raw['notify-caller'] === true,
            noticeFile: notice?.[0] ?? null,
            notice: notice?.[1] ?? null,
            channels: channelsOf(raw),
        };
    }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

/** Whether the model has a notification document: then the part is used (R17-3). */
export const usesNotifications = (model: Model): boolean => model.v06.notifications.length > 0;

// ---- the scopes of the expressions ----

const TEXT: FeelType = { is: 'string' };
/** `caller`: the event's caller metadata of R15-12. */
export const CALLER_TYPE: FeelType = {
    is: 'object',
    of: { subject: TEXT, tenant: TEXT, realSubject: TEXT, system: TEXT },
};
/** `recipient` of a hole: `{subject, locale}`. */
export const RECIPIENT_TYPE: FeelType = { is: 'object', of: { subject: TEXT, locale: TEXT } };

const eventType = (event: Event | null): FeelType =>
    event === null ? { is: 'any' } : { is: 'object', of: scopeOf(event.data.fields) };

const flagsType = (model: Model): FeelType => ({
    is: 'object',
    of: Object.fromEntries(model.flags.names.map((name) => [name, { is: 'boolean' } as FeelType])),
});

/** The scope of `when`: event, caller, flags. */
export const whenScope = (model: Model, doc: NotifyDoc): FeelScope => ({
    event: eventType(doc.event),
    caller: CALLER_TYPE,
    flags: flagsType(model),
});
/** The scope of `tenant` and of a `subject` rule: event, caller. */
export const valueScope = (doc: NotifyDoc): FeelScope => ({ event: eventType(doc.event), caller: CALLER_TYPE });
/** The scope of a hole and of `link`: event, caller, recipient. */
export const holeScope = (doc: NotifyDoc): FeelScope => ({
    event: eventType(doc.event),
    caller: CALLER_TYPE,
    recipient: RECIPIENT_TYPE,
});

/** The locales of a notice in file order, each with its `title`, `text` and optional `html`. */
export const noticeLocales = (notice: Rec): [string, Rec][] =>
    Object.entries(rec(notice['locales'])).map(([code, block]) => [code, rec(block)]);

/** The event fields an expression reads as `event.<field>`. */
const eventFields = (node: FeelNode, out: Set<string> = new Set()): Set<string> => {
    if (node.t === 'path' && node.target.t === 'id' && node.target.name === 'event') out.add(node.property);
    for (const value of Object.values(node)) {
        for (const child of Array.isArray(value) ? value : [value]) {
            if (child !== null && typeof child === 'object' && typeof (child as FeelNode).t === 'string') {
                eventFields(child as FeelNode, out);
            }
        }
    }
    return out;
};

/** The parts of a `+` chain, left to right. */
const plusParts = (node: FeelNode): FeelNode[] =>
    node.t === 'bin' && node.op === '+' ? [...plusParts(node.l), ...plusParts(node.r)] : [node];

/**
 * R17-32: `link` is one 0002 expression, or a `+` chain of them whose parts are joined as texts (a path built from a
 * literal and an id); each part reads like a hole. The nodes of the parts, or the reasons it does not read.
 */
export const readLink = (source: string, scope: FeelScope): { parts: FeelNode[] | null; errors: string[] } => {
    const whole = readHole(source, scope);
    if (whole.node !== null && whole.errors.length === 0) return { parts: [whole.node], errors: [] };
    let tree: FeelNode;
    try {
        tree = parseFeel(source);
    } catch {
        return { parts: null, errors: whole.errors };
    }
    const parts = plusParts(tree);
    if (parts.length < 2) return { parts: null, errors: whole.errors };
    const errors = parts.flatMap((part) =>
        part.t === 'cond' || part.t === 'quant' || part.t === 'filter'
            ? ['a conditional, loop or filter is outside the subset of a link']
            : checkFeel(part, scope)
    );
    return errors.length > 0 ? { parts: null, errors } : { parts, errors: [] };
};

/** R17-48: the personal event fields the template reads. */
export const personalReads = (doc: NotifyDoc): string[] => {
    if (doc.event === null || doc.notice === null) return [];
    const personal = new Set(doc.event.data.fields.filter((f) => f.dataClass === 'personal').map((f) => f.name));
    const sources: string[] = [];
    for (const [, block] of noticeLocales(doc.notice)) {
        for (const key of ['title', 'text', 'html']) {
            if (typeof block[key] !== 'string') continue;
            for (const piece of splitHoles(block[key] as string).pieces) {
                if ('source' in piece) sources.push(piece.source);
            }
        }
    }
    const nodes: FeelNode[] = sources.flatMap((source) => readHole(source, holeScope(doc)).node ?? []);
    if (typeof doc.notice['link'] === 'string') nodes.push(...readLink(doc.notice['link'], holeScope(doc)).parts ?? []);
    const read = new Set<string>();
    for (const node of nodes) for (const field of eventFields(node)) if (personal.has(field)) read.add(field);
    return [...read].sort();
};

// ---- lookups ----

/** A query by name in any bounded context. */
export const queryNamed = (model: Model, name: string): Query | null =>
    model.boundedContexts.flatMap((c) => c.queries).find((q) => q.name === name) ?? null;

const readModelOf = (model: Model, query: Query): ReadModel | null =>
    model.boundedContexts.find((c) => c.name === query.boundedContext)?.readModels.find((r) =>
        r.name === query.readModel
    ) ?? null;

/** Own sign-in whose name field is an e-mail (0017 `email`): the name is the mail address (R17-39). */
export const signInByEmail = (model: Model): boolean =>
    model.auth.config?.mode === 'issue' &&
    model.aggregates().some((aggregate) =>
        [...aggregate.commands.map((c) => c.data), ...aggregate.events.map((e) => e.data)].some((schema) =>
            schema.fields.some((field) =>
                field.signIn === 'name' &&
                (field.fieldType?.base === 'email' || rec(field.schema)['x-field-type'] === 'email')
            )
        )
    );

const list = (text: string | undefined): string[] =>
    (text ?? '').split(',').map((name) => name.trim()).filter((name) => name !== '');

/** The `<system>.<call>` of a mail channel, split; null when it is not of that shape. */
export const mailCall = (channel: ChannelSpec): { system: string; call: string } | null => {
    const text = channel.raw['call'];
    if (typeof text !== 'string') return null;
    const at = text.indexOf('.');
    return at <= 0 || at === text.length - 1 ? null : { system: text.slice(0, at), call: text.slice(at + 1) };
};

const bodyReads = (call: Rec): string =>
    [...Object.values(rec(call['body'])), ...Object.values(rec(call['params']))]
        .map((spec) => String(rec(spec)['from'] ?? '').replace(/"[^"]*"|'[^']*'/g, '')).join('\n');

// ---- the findings ----

const expressionErrors = (source: unknown, scope: FeelScope, wanted: 'value' | 'predicate'): string[] =>
    typeof source !== 'string' ? ['it is no text'] : readFeel(source, scope, wanted).errors;

/** 0020-E5 of a template file, read over the scope of its notification. */
const templateErrors = (doc: NotifyDoc): string[] => {
    const errors: string[] = [];
    const notice = doc.notice!;
    const file = doc.noticeFile!;
    const locales = noticeLocales(notice);
    const scope = holeScope(doc);
    const fallback = notice['default-locale'];
    if (locales.length === 0) errors.push(`0020-E5: ${file}: it has no locales`);
    if (typeof fallback !== 'string') errors.push(`0020-E5: ${file}: it has no default-locale`);
    else if (!locales.some(([code]) => code === fallback)) {
        errors.push(`0020-E5: ${file}: default-locale "${fallback}" names no locale of the file`);
    }
    for (const [code, block] of locales) {
        for (const key of ['title', 'text', 'html']) {
            const value = block[key];
            if (value === undefined && key === 'html') continue;
            if (typeof value !== 'string') {
                errors.push(`0020-E5: ${file}: locale ${code} has no ${key}`);
                continue;
            }
            const split = splitHoles(value);
            for (const error of split.errors) errors.push(`0020-E5: ${file}: locale ${code} ${key}: ${error}`);
            for (const piece of split.pieces) {
                if (!('source' in piece)) continue;
                for (const error of readHole(piece.source, scope).errors) {
                    errors.push(`0020-E5: ${file}: locale ${code} ${key}: {{ ${piece.source} }}: ${error}`);
                }
            }
        }
    }
    if (notice['link'] !== undefined) {
        const link = notice['link'];
        for (const error of typeof link === 'string' ? readLink(link, scope).errors : ['it is no text']) {
            errors.push(`0020-E5: ${file}: link: ${error}`);
        }
    }
    for (const [code, text] of Object.entries(rec(notice['erased']))) {
        if (typeof text !== 'string') errors.push(`0020-E5: ${file}: erased ${code} is no text`);
    }
    return errors;
};

const mailErrors = (model: Model, channel: ChannelSpec, at: string): Findings => {
    const out: Findings = { errors: [], warnings: [] };
    const raw = channel.raw;
    const call = mailCall(channel);
    const system = call === null ? undefined : model.wiring.outbound.get(call.system);
    const spec = system === undefined ? undefined : rec(system['calls'])[call!.call];
    if (raw['call'] === undefined) out.errors.push(`0020-E6: ${at}: channel mail has no call`);
    else if (spec === undefined) {
        out.errors.push(`0020-E6: ${at}: channel mail: call ${JSON.stringify(raw['call'])} is no outbound call`);
    } else {
        if (rec(spec)['template'] !== undefined) {
            out.errors.push(`0020-E6: ${at}: channel mail: call ${raw['call']} has a template of its own`);
        }
        const reads = bodyReads(rec(spec));
        for (const part of ['to', 'subject', 'text']) {
            if (!new RegExp(`\\bmail\\s*\\.\\s*${part}\\b`).test(reads)) {
                out.errors.push(`0020-E6: ${at}: channel mail: call ${raw['call']} does not use mail.${part}`);
            }
        }
    }
    const address = raw['address'];
    if (address === undefined) {
        if (!signInByEmail(model)) {
            out.warnings.push(
                `0020-W1: ${at}: channel mail has no address and the model has no own sign-in by e-mail, ` +
                    'so no recipient has an address',
            );
        }
        return out;
    }
    const name = rec(address)['query'];
    const query = typeof name === 'string' ? queryNamed(model, name) : null;
    const field = rec(address)['field'];
    const readModel = query === null ? null : readModelOf(model, query);
    if (query === null) out.errors.push(`0020-E6: ${at}: channel mail: address names no query`);
    else if (typeof field !== 'string' || !(readModel?.columns.fields.some((c) => c.name === field) ?? false)) {
        out.errors.push(
            `0020-E6: ${at}: channel mail: address field ${
                JSON.stringify(field ?? null)
            } is no field of ${query.readModel}`,
        );
    }
    return out;
};

const channelFindings = (model: Model, doc: NotifyDoc, at: string): Findings => {
    const out: Findings = { errors: [], warnings: [] };
    const hosts = new Set((model.auth.config?.hosts ?? []).map((host) => String(rec(host)['name'] ?? '')));
    if (doc.channels.length === 0) out.errors.push(`0020-E6: ${at}: it has no channel`);
    for (const channel of doc.channels) {
        if (!(CHANNELS as readonly string[]).includes(channel.name)) {
            out.errors.push(`0020-E6: ${at}: "${channel.name}" is no channel (${CHANNELS.join(', ')})`);
            continue;
        }
        const given = channel.raw['default'];
        if (given !== undefined && !['on', 'off', true, false].includes(given as string | boolean)) {
            out.errors.push(`0020-E6: ${at}: channel ${channel.name}: default is on or off`);
        }
        if (channel.locked && !channel.on) {
            out.errors.push(`0020-E6: ${at}: channel ${channel.name}: locked needs default: on`);
        }
        if (channel.name === 'mail') {
            const found = mailErrors(model, channel, at);
            out.errors.push(...found.errors);
            out.warnings.push(...found.warnings);
        } else if (channel.name === 'host-feed') {
            const host = channel.raw['host'];
            if (typeof host !== 'string' || !hosts.has(host)) {
                out.errors.push(`0020-E6: ${at}: channel host-feed: host ${JSON.stringify(host ?? null)} is no host`);
            }
        } else if (channel.name === 'webhook') {
            if (!list(model.annotations[ANNOTATION.delivers]).includes(`notification.${doc.name}`)) {
                out.errors.push(
                    `0020-E7: ${at}: channel webhook needs notification.${doc.name} in the domain's delivers list`,
                );
            }
        } else if (channel.name === 'chat' && model.access.roleAdmins.length === 0) {
            out.warnings.push(`0020-W3: ${at}: channel chat, but the domain has no role-admins to register a target`);
        }
    }
    return out;
};

const recipientErrors = (model: Model, doc: NotifyDoc, at: string): string[] => {
    const errors: string[] = [];
    const raw = doc.raw['recipients'];
    if (raw !== undefined && !Array.isArray(raw)) return [`0020-E4: ${at}: recipients is no list`];
    const known = new Set(model.actors.map((actor) => actor.name));
    (Array.isArray(raw) ? raw : []).forEach((item, index) => {
        const rule = rec(item);
        const keys = Object.keys(rule);
        const where = `${at}: recipient ${index + 1}`;
        for (const key of keys.filter((key) => !RULE_KEYS.includes(key))) {
            errors.push(`0020-E4: ${where} has the unknown key ${key}`);
        }
        const set = keys.filter((key) => RULE_KEYS.includes(key));
        if (set.length !== 1) {
            errors.push(`0020-E4: ${where} needs exactly one of ${RULE_KEYS.join(', ')}`);
            return;
        }
        if (set[0] === 'subject') {
            for (const error of expressionErrors(rule['subject'], valueScope(doc), 'value')) {
                errors.push(`0020-E2: ${where} subject: ${error}`);
            }
        } else if (set[0] === 'actors') {
            const actors = rule['actors'];
            if (!Array.isArray(actors) || actors.length === 0) errors.push(`0020-E4: ${where}: actors is no list`);
            else {
                for (const actor of actors) {
                    if (!known.has(String(actor))) errors.push(`0020-E3: ${where} names "${actor}", which is no actor`);
                }
            }
        } else if (rule['record-callers'] !== true) errors.push(`0020-E4: ${where}: record-callers is true or absent`);
    });
    return errors;
};

const docFindings = (model: Model, doc: NotifyDoc): Findings => {
    const out: Findings = { errors: [], warnings: [] };
    const at = `notification "${doc.name}"`;
    const raw = doc.raw;
    if (doc.event === null) {
        out.errors.push(`0020-E1: ${at}: on ${JSON.stringify(raw['on'] ?? null)} names no event of the model`);
    }
    if (doc.notice === null) {
        out.errors.push(
            `0020-E1: ${at}: template ${JSON.stringify(raw['template'] ?? null)} names no *.notice.yaml file beside it`,
        );
    }
    if (raw['when'] !== undefined) {
        for (const error of expressionErrors(raw['when'], whenScope(model, doc), 'predicate')) {
            out.errors.push(`0020-E2: ${at}: when: ${error}`);
        }
    }
    if (raw['tenant'] !== undefined) {
        for (const error of expressionErrors(raw['tenant'], valueScope(doc), 'value')) {
            out.errors.push(`0020-E4: ${at}: tenant: ${error}`);
        }
    }
    out.errors.push(...recipientErrors(model, doc, at));
    if (doc.notice !== null) out.errors.push(...templateErrors(doc));
    const channels = channelFindings(model, doc, at);
    out.errors.push(...channels.errors);
    out.warnings.push(...channels.warnings);
    const personal = doc.channels.filter((c) => (PERSONAL_CHANNELS as readonly string[]).includes(c.name));
    const recipients = Array.isArray(raw['recipients']) ? raw['recipients'] : [];
    if (recipients.length === 0 && personal.length > 0) {
        out.errors.push(`0020-E7: ${at}: it has no recipients, but the channel ${personal[0].name} needs some`);
    }
    const reads = personalReads(doc);
    // Mail, push and host-feed stay with the data subject only when every rule names `event.<its subject field>`.
    const owners = new Set(
        doc.event?.data.fields.filter((f) => reads.includes(f.name)).map((f) => `event.${f.dataSubject ?? ''}`) ?? [],
    );
    const broad = doc.rules.some((rule) =>
        rule.kind !== 'subject' || owners.size !== 1 || !owners.has(rule.source.replace(/\s+/g, ''))
    );
    for (const channel of reads.length === 0 ? [] : doc.channels) {
        const leaves = channel.name === 'chat' || channel.name === 'webhook' ||
            (broad && ['mail', 'push', 'host-feed'].includes(channel.name));
        if (leaves) {
            out.warnings.push(
                `0020-W2: ${at}: channel ${channel.name} sends the personal field ${
                    reads.join(', ')
                } to others than its data subject; forget cannot call it back`,
            );
        }
    }
    return out;
};

const findings = (model: Model): Findings => {
    if (!usesNotifications(model)) return { errors: [], warnings: [] };
    const out: Findings = { errors: [], warnings: [] };
    for (const aggregate of model.aggregates()) {
        if (aggregate.name === 'notifications') {
            out.errors.push('0020-E8: aggregate "notifications": the name is the reserved stream type of 0020');
        }
        for (const event of aggregate.events.filter((e) => e.name === 'notifications')) {
            out.errors.push(`0020-E8: event "${aggregate.name}.${event.name}": the name is the reserved stream type`);
        }
    }
    const docs = notificationsOf(model);
    for (const doc of docs) {
        const found = docFindings(model, doc);
        out.errors.push(...found.errors);
        out.warnings.push(...found.warnings);
    }
    const named = new Set(docs.map((doc) => doc.noticeFile));
    for (const file of [...model.v06.notices.keys()].sort()) {
        if (!named.has(file)) out.errors.push(`0020-E1: ${file}: no notification names this template`);
    }
    return { errors: [...new Set(out.errors)], warnings: [...new Set(out.warnings)] };
};

export const notificationsLint: V06Lint = {
    findings,
    placement: () => [],
};
