// The checker over names whose types are words or JSON Schemas, as the tests and the shared vectors write them.

import { ANY, checkFeel, type FeelNode, type FeelScope, schemaType, type Wanted } from '../src/feel/feel.ts';

export type Types = Record<string, string | Record<string, unknown>>;

export const scope = (types: Types): FeelScope =>
    Object.fromEntries(
        Object.entries(types).map(([name, type]) => [
            name,
            typeof type !== 'string' ? schemaType(type) : type === 'any' ? ANY : schemaType({ type }),
        ]),
    );

/** The findings on an expression over `names`; a name without a type can hold anything. */
export const validateFeel = (node: FeelNode, names: string[], types: Types = {}, wanted: Wanted = 'value'): string[] =>
    checkFeel(node, scope(Object.fromEntries(names.map((name) => [name, types[name] ?? 'any']))), wanted);
