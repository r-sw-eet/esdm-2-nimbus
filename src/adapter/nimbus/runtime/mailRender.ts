// Mail content (0014): the locale pick, the holes and their text, rendered before each attempt (R17-17 to R17-22).

export type Rec = Record<string, unknown>;

/** The values a hole reads: the call's context. */
export interface MailValues {
    event: Rec;
    command: Rec;
}

/** A literal piece of a template, or a hole: one compiled 0002 expression. */
export type MailPiece = string | ((values: MailValues) => unknown);

export interface MailBlock {
    subject: readonly MailPiece[];
    text: readonly MailPiece[];
    html: readonly MailPiece[] | null;
}

export interface MailTemplate {
    localeFrom: (values: MailValues) => unknown;
    defaultLocale: string;
    /** `env` names the variable of a `${NAME}` sender address; null for a literal one. */
    sender: { name: string; email: string; env: string | null };
    /** In the order of the file. */
    locales: Readonly<Record<string, MailBlock>>;
}

/** The value the body fields of a templated call read as `mail` (R17-18). */
export interface Mail {
    subject: string;
    text: string;
    html: string | null;
    sender: { name: string; email: string };
    locale: string;
}

/** HTML_ESCAPES: a value never adds markup to the html of a mail. */
const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]);

/** A number as 0002 writes it: plain decimal digits, never an exponent; -0 is 0. */
export const feelNumberText = (value: number): string => {
    if (Object.is(value, -0) || value === 0) return '0';
    const plain = String(value);
    const match = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(plain);
    if (match === null) return plain;
    const [, sign, head, tail = '', power] = match;
    const digits = head + tail;
    const point = 1 + Number(power);
    if (point <= 0) return `${sign}0.${'0'.repeat(-point)}${digits}`;
    if (point >= digits.length) return sign + digits + '0'.repeat(point - digits.length);
    return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
};

/** R17-19: null is empty, a text itself, a number or boolean its FEEL text, a date its ISO text, else JSON. */
export const holeText = (value: unknown): string => {
    if (value === null || value === undefined) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'number') return Number.isFinite(value) ? feelNumberText(value) : '';
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString();
    try {
        return JSON.stringify(value) ?? '';
    } catch {
        return '';
    }
};

/** R17-17: same code without case, else the same primary language subtag, else the default; a non-text picks it. */
export const pickLocale = (value: unknown, codes: readonly string[], fallback: string): string => {
    if (typeof value !== 'string') return fallback;
    const wanted = value.toLowerCase();
    const same = codes.find((code) => code.toLowerCase() === wanted);
    if (same !== undefined) return same;
    const primary = wanted.split('-')[0];
    return codes.find((code) => code.toLowerCase() === primary) ??
        codes.find((code) => code.toLowerCase().split('-')[0] === primary) ?? fallback;
};

/** Rendering never fails at send time: a hole that throws is empty. */
const evaluate = (hole: (values: MailValues) => unknown, values: MailValues): unknown => {
    try {
        return hole(values);
    } catch {
        return null;
    }
};

const render = (pieces: readonly MailPiece[], values: MailValues, text: (hole: string) => string): string =>
    pieces.map((piece) => typeof piece === 'string' ? piece : text(holeText(evaluate(piece, values)))).join('');

/** One subject line: CR, LF and tab become a space. */
const oneLine = (text: string): string => text.replace(/[\r\n\t]/g, ' ');

/** R17-18: the rendered mail in the picked locale; the same values always give the same mail (R17-20). */
export const renderMail = (template: MailTemplate, values: MailValues): Mail => {
    const codes = Object.keys(template.locales);
    const locale = pickLocale(evaluate(template.localeFrom, values), codes, template.defaultLocale);
    const block = template.locales[locale] ?? template.locales[template.defaultLocale];
    const email = template.sender.env === null ? template.sender.email : Deno.env.get(template.sender.env) ?? '';
    return {
        subject: oneLine(render(block.subject, values, (hole) => hole)),
        text: render(block.text, values, (hole) => hole),
        html: block.html === null ? null : render(block.html, values, escapeHtml),
        sender: { name: template.sender.name, email },
        locale,
    };
};

/** The personal reference of a stored value (R15-61): `{"$personal": <subject>}`. */
const personalSubject = (value: unknown): string | null => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
    const subject = (value as Rec)['$personal'];
    return typeof subject === 'string' ? subject : null;
};

/** One chain row as the personal store reads it: its data, oldest row first. */
export type ChainReader = (subject: string) => Promise<readonly { data: unknown }[]>;

/** R17-22: the personal values joined at render time, newest value of the chain; an erased chain joins null. */
export const joinPersonal = async (data: Rec, chainOf: ChainReader): Promise<Rec> => {
    const joined: Rec = { ...data };
    for (const [field, value] of Object.entries(data)) {
        const subject = personalSubject(value);
        if (subject === null) continue;
        let found: unknown = null;
        for (const row of await chainOf(subject)) {
            const raw = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
            if (raw !== null && typeof raw === 'object' && Object.hasOwn(raw, field)) found = (raw as Rec)[field];
        }
        joined[field] = found ?? null;
    }
    return joined;
};
