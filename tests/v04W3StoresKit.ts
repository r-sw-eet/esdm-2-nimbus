// The data of an `eventstore` row as PostgreSQL prints a jsonb value, computed here without a database, so the
// vector of formula version 2 checks the trigger instead of repeating it.

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const encoder = new TextEncoder();

/** Keys as jsonb orders them: the shorter in bytes first, then byte by byte. */
const byJsonbOrder = (a: string, b: string): number => {
    const [x, y] = [encoder.encode(a), encoder.encode(b)];
    if (x.length !== y.length) return x.length - y.length;
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i];
    return 0;
};

const ESCAPES: Record<string, string> = {
    '"': '\\"',
    '\\': '\\\\',
    '\b': '\\b',
    '\f': '\\f',
    '\n': '\\n',
    '\r': '\\r',
    '\t': '\\t',
};

const stringText = (value: string): string =>
    '"' + [...value].map((c) =>
        ESCAPES[c] ?? (c.charCodeAt(0) < 0x20 ? '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0') : c)
    ).join('') + '"';

/** A number as numeric prints it: plain decimals, never an exponent. */
export const numericText = (value: number): string => {
    const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(value));
    if (match === null) throw new Error('no JSON number: ' + value);
    const [, sign, whole, fraction = '', exponent = '0'] = match;
    const digits = whole + fraction;
    const point = whole.length + Number(exponent);
    const text = point <= 0
        ? '0.' + '0'.repeat(-point) + digits
        : point >= digits.length
        ? digits + '0'.repeat(point - digits.length)
        : digits.slice(0, point) + '.' + digits.slice(point);
    return sign + text.replace(/^0+(?=\d)/, '');
};

/** `value::text` of a jsonb value. */
export const jsonbText = (value: Json): string => {
    if (value === null) return 'null';
    if (typeof value === 'boolean') return String(value);
    if (typeof value === 'number') return numericText(value);
    if (typeof value === 'string') return stringText(value);
    if (Array.isArray(value)) return '[' + value.map(jsonbText).join(', ') + ']';
    const keys = Object.keys(value).sort(byJsonbOrder);
    return '{' + keys.map((k) => stringText(k) + ': ' + jsonbText(value[k])).join(', ') + '}';
};

/** The data a row hands the official client: the payload in the envelope of the EventSourcingDB target. */
export const envelope = (
    payload: Json,
    meta: { correlation: string | null; causation: string | null; caller?: Json },
): string =>
    jsonbText({
        payload,
        nimbusMeta: {
            ...(meta.correlation === null ? {} : { correlationid: meta.correlation }),
            ...(meta.causation === null ? {} : { causationid: meta.causation }),
            ...(meta.caller == null ? {} : { caller: meta.caller }),
        },
    });

export const V2_VECTOR = new URL('./family/vectors/hash-chain-v2.json', import.meta.url);
