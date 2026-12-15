// The lints of Mail content (0014, R17-16 to R17-19), and the reading of a template the emitter shares with them.

import { commonScope, type FeelNode, type FeelScope, readFeel, scopeOf } from '../../feel/feel.ts';
import type { Findings, Model } from '../../model/types.ts';
import { madeBy06, planWiring } from '../../model/wiring.ts';
import type { V06Lint } from '../v06Rules.ts';

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Rec : {});

/** A literal piece of a template text, or the source of one hole. */
export type HolePiece = { text: string } | { source: string };

/** R17-19: `{{ <expr> }}` around one 0002 expression, nothing else; the text between is literal. */
export const splitHoles = (text: string): { pieces: HolePiece[]; errors: string[] } => {
    const pieces: HolePiece[] = [];
    const errors: string[] = [];
    let at = 0;
    while (at < text.length) {
        const open = text.indexOf('{{', at);
        if (open < 0) break;
        if (open > at) pieces.push({ text: text.slice(at, open) });
        const close = text.indexOf('}}', open + 2);
        if (close < 0) {
            errors.push(`a hole opens at "${text.slice(open, open + 20)}" and never closes`);
            at = text.length;
            break;
        }
        const source = text.slice(open + 2, close).trim();
        if (source.includes('{{')) errors.push(`a hole holds another hole: "{{ ${source} }}"`);
        else if (source === '') errors.push('a hole is empty');
        else pieces.push({ source });
        at = close + 2;
    }
    if (at < text.length) pieces.push({ text: text.slice(at) });
    return { pieces, errors };
};

/** 0014 section 1: no loops, no conditionals, no filters inside a hole. */
const outsideSubset = (node: FeelNode): string | null => {
    if (node.t === 'cond') return 'a conditional';
    if (node.t === 'quant') return 'a loop';
    if (node.t === 'filter') return 'a filter';
    for (const value of Object.values(node)) {
        for (const child of Array.isArray(value) ? value : [value]) {
            if (child !== null && typeof child === 'object' && typeof (child as FeelNode).t === 'string') {
                const found = outsideSubset(child as FeelNode);
                if (found !== null) return found;
            }
        }
    }
    return null;
};

/** One hole or `locale-from` read over the call's scope: the node, or the reasons it is no 0002 expression here. */
export const readHole = (source: string, scope: FeelScope): { node: FeelNode | null; errors: string[] } => {
    const read = readFeel(source, scope);
    if (read.node === null || read.errors.length > 0) return read;
    const banned = outsideSubset(read.node);
    return banned === null ? read : { node: null, errors: [`${banned} is outside the subset of a hole`] };
};

/** The values a hole of this call reads: like the call's body, `event` of its handlers, else `event` and `command`. */
export const callScope = (model: Model, system: string, capability: string): FeelScope => {
    const scopes: FeelScope[] = [];
    for (const handler of planWiring(model).plan?.handlers ?? []) {
        if (!handler.calls.some((c) => c.system === system && c.capability === capability)) continue;
        const declared = model.eventHandlers.find((h) => h.name === handler.name);
        const events = (declared?.handles ?? []).flatMap((ref) => model.event(ref) ?? []);
        scopes.push(commonScope(events.map((event) => scopeOf(event.data))));
    }
    return scopes.length > 0
        ? { event: { is: 'object', of: commonScope(scopes) } }
        : { event: { is: 'any' }, command: { is: 'any' } };
};

/** The template a call names (R17-16): its parsed file, or null when the call has none or the folder lacks it. */
export const templateOf = (model: Model, system: string, capability: string): { file: string; doc: Rec } | null => {
    const file = rec(rec(model.wiring.outbound.get(system)?.['calls'])[capability])['template'];
    const doc = typeof file === 'string' ? model.wiring.mailTemplates?.get(file) : undefined;
    return typeof file === 'string' && doc !== undefined ? { file, doc: rec(doc) } : null;
};

/** Whether any outbound call names a template. */
export const usesTemplates = (model: Model): boolean =>
    [...model.wiring.outbound.values()].some((doc) =>
        Object.values(rec(doc['calls'])).some((call) => rec(call)['template'] !== undefined)
    );

const SENDER_ENV = /^\$\{([A-Z][A-Z0-9_]*)\}$/;

/** The variable of a `${NAME}` sender address, or null for a literal one. */
export const senderEnv = (email: unknown): string | null =>
    typeof email === 'string' ? SENDER_ENV.exec(email)?.[1] ?? null : null;

const literalAddress = (email: unknown): boolean =>
    typeof email === 'string' && email !== '' && !email.includes('$') && !/\s/.test(email);

/** The `from` texts of a call's body without their string literals, for what they read. */
const bodyReads = (call: Rec): string =>
    Object.values(rec(call['body'])).map((spec) => String(rec(spec)['from'] ?? '').replace(/"[^"]*"|'[^']*'/g, ''))
        .join('\n');

/** E1, E3, E4 and E5 of one template file, read over the scope of the call that names it. */
const templateFindings = (file: string, doc: Rec, scope: FeelScope): string[] => {
    const errors: string[] = [];
    const locales = rec(doc['locales']);
    if (Object.keys(locales).length === 0) return [`0014-E1: ${file}: is no mail template, it has no locales`];
    const fallback = doc['default-locale'];
    if (typeof fallback !== 'string' || !Object.hasOwn(locales, fallback)) {
        errors.push(`0014-E4: ${file}: default-locale ${JSON.stringify(fallback ?? null)} names no locale of the file`);
    }
    for (const [code, raw] of Object.entries(locales)) {
        const block = rec(raw);
        for (const key of ['subject', 'text', 'html']) {
            const value = block[key];
            if (value === undefined && key === 'html') continue;
            if (typeof value !== 'string') {
                errors.push(`0014-E5: ${file}: locale ${code} has no ${key} text`);
                continue;
            }
            const split = splitHoles(value);
            for (const error of split.errors) errors.push(`0014-E3: ${file}: locale ${code} ${key}: ${error}`);
            for (const piece of split.pieces) {
                if (!('source' in piece)) continue;
                for (const error of readHole(piece.source, scope).errors) {
                    errors.push(`0014-E3: ${file}: locale ${code} ${key}: {{ ${piece.source} }}: ${error}`);
                }
            }
        }
    }
    const localeFrom = doc['locale-from'] ?? 'event.locale';
    for (const error of typeof localeFrom === 'string' ? readHole(localeFrom, scope).errors : ['it is no text']) {
        errors.push(`0014-E3: ${file}: locale-from: ${error}`);
    }
    const email = rec(doc['sender'])['email'];
    if (senderEnv(email) === null && !literalAddress(email)) {
        errors.push(`0014-E5: ${file}: sender.email ${JSON.stringify(email ?? null)} is neither a literal nor \${ENV}`);
    }
    return errors;
};

const findings = (model: Model): Findings => {
    const errors: string[] = [];
    const named = new Set<string>();
    const made = madeBy06(model).mail;
    for (const [system, doc] of model.wiring.outbound) {
        for (const [capability, raw] of Object.entries(rec(doc['calls']))) {
            const call = rec(raw);
            const at = `outbound/${system}.yaml ${capability}`;
            const reads = bodyReads(call);
            if (call['template'] === undefined) {
                if (/\bmail\b/.test(reads) && !made.has(`${system}/${capability}`)) {
                    errors.push(`0014-E6: ${at}: the body reads mail, but the call has no template`);
                }
                continue;
            }
            const template = templateOf(model, system, capability);
            if (template === null) {
                errors.push(
                    `0014-E1: ${at}: template ${JSON.stringify(call['template'])} names no *.mail.yaml file next to it`,
                );
            } else named.add(template.file);
            for (const field of Object.keys(rec(call['body']))) {
                if (field.toLowerCase().replace(/[-_]/g, '') === 'templateid') {
                    errors.push(`0014-E2: ${at}: the body carries the provider template id "${field}" beside template`);
                }
            }
            for (const part of ['subject', 'text']) {
                if (!new RegExp(`\\bmail\\s*\\.\\s*${part}\\b`).test(reads)) {
                    errors.push(`0014-E6: ${at}: the body does not use mail.${part}`);
                }
            }
            if (template !== null) {
                errors.push(...templateFindings(template.file, template.doc, callScope(model, system, capability)));
            }
        }
    }
    for (const file of model.wiring.mailTemplates?.keys() ?? []) {
        if (!named.has(file)) errors.push(`0014-E1: outbound/${file}: no call names this template`);
    }
    return { errors: [...new Set(errors)], warnings: [] };
};

export const mailTemplateLint: V06Lint = {
    findings,
    placement: () => [],
};
