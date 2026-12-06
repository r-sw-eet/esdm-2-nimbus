import { FeelError } from './lexer.ts';
import { type FeelNode, parseFeel } from './parser.ts';
import { validateFeel } from './feel.ts';

/**
 * A FEEL context literal - `{ requestId: id, name: customerName }` - as used by extension
 * proposal 0005 to say what a reaction's emitted command carries. Values are ordinary FEEL
 * expressions bound against the handled event's payload, so the expression language comes from
 * the FEEL parser and this module only splits the context into its entries.
 */
export const parseMapping = (source: string): Map<string, FeelNode> => {
    const body = source.trim();
    if (!body.startsWith('{') || !body.endsWith('}')) {
        throw new FeelError('A mapping must be a FEEL context literal: { key: expression, ... }');
    }

    const entries = new Map<string, FeelNode>();
    for (const entry of splitTopLevel(body.slice(1, -1))) {
        if (entry.trim() === '') {
            continue;
        }
        const colon = colonAt(entry);
        if (colon < 0) {
            throw new FeelError(`Mapping entry is not "key: expression": "${entry.trim()}"`);
        }
        const key = entry.slice(0, colon).trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
            throw new FeelError(`Mapping key is not a field name: "${key}"`);
        }
        if (entries.has(key)) {
            throw new FeelError(`Mapping assigns "${key}" twice`);
        }
        entries.set(key, parseFeel(entry.slice(colon + 1)));
    }

    if (entries.size === 0) {
        throw new FeelError('A mapping must assign at least one field');
    }

    return entries;
};

/** Binding and arithmetic errors for every value expression, prefixed with the key they came from. */
export const validateMapping = (
    mapping: Map<string, FeelNode>,
    allowedFields: string[],
    fieldTypes: Record<string, string> = {},
): string[] => {
    const errors: string[] = [];
    for (const [key, value] of mapping) {
        for (const error of validateFeel(value, allowedFields, fieldTypes)) {
            errors.push(`${key}: ${error}`);
        }
    }

    return errors;
};

/** Splits on top-level commas only, so a nested list or call keeps its own separators. */
export const splitTopLevel = (body: string): string[] => {
    const parts: string[] = [];
    let depth = 0;
    let inString = false;
    let start = 0;

    for (let i = 0; i < body.length; i++) {
        const c = body[i];
        if (c === '"') {
            inString = !inString;
        } else if (!inString && (c === '(' || c === '[' || c === '{')) {
            depth++;
        } else if (!inString && (c === ')' || c === ']' || c === '}')) {
            depth--;
        } else if (!inString && depth === 0 && c === ',') {
            parts.push(body.slice(start, i));
            start = i + 1;
        }
    }
    parts.push(body.slice(start));

    return parts;
};

/** The key separator, skipping any colon inside a nested expression or a string. */
export const colonAt = (entry: string): number => {
    let depth = 0;
    let inString = false;

    for (let i = 0; i < entry.length; i++) {
        const c = entry[i];
        if (c === '"') {
            inString = !inString;
        } else if (!inString && (c === '(' || c === '[' || c === '{')) {
            depth++;
        } else if (!inString && (c === ')' || c === ']' || c === '}')) {
            depth--;
        } else if (!inString && depth === 0 && c === ':') {
            return i;
        }
    }

    return -1;
};
