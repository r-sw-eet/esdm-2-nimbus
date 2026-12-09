import { commonScope, type FeelNode, type FeelScope, readFeel } from '../feel/feel.ts';
import type { Findings, NamedRule } from './types.ts';

export type CompiledRule = { name: string; node: FeelNode };

/** The named rules of a document that are compiled one by one (0002): FEEL ones are checked, prose ones are named. */
export const compiledRules = (
    where: string,
    what: string,
    rules: NamedRule[],
    scopes: FeelScope[],
): Findings & { rules: CompiledRule[] } => {
    const out: Findings & { rules: CompiledRule[] } = { rules: [], errors: [], warnings: [] };
    for (const { name, rule, feel } of rules) {
        if (!feel) {
            out.warnings.push(`0002 W1: ${where}: ${what} "${name}" is prose, so it is not compiled`);
            continue;
        }
        // Each scope on its own, then the common one: that last check tells the filters their names.
        const { node, errors } = readFeel(rule, commonScope(scopes), 'predicate');
        const all = scopes.length < 2 ? errors : [
            ...scopes.flatMap((scope) => readFeel(rule, scope, 'predicate').errors),
            ...errors,
        ];
        for (const error of new Set(all)) {
            out.errors.push(`${feelCode(node, error)}: ${where}: ${what} "${name}": ${error}`);
        }
        if (node !== null) out.rules.push({ name, node });
    }

    return out;
};

/** The codes of 0002: E1 the text, E2 a name, E3 the types, E4 a predicate that gives no boolean. */
export const feelCode = (node: FeelNode | null, error: string): string =>
    '0002 ' +
    (node === null || /takes \d|takes a literal|no existing day|literal zero/.test(error)
        ? 'E1'
        : error.startsWith('unknown field')
        ? 'E2'
        : error.startsWith('the rule gives')
        ? 'E4'
        : 'E3');
