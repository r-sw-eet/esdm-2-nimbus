import { type Issue, judge, type Rule } from '../adapter/nimbus/runtime/values.ts';
import type { Aggregate, Command, Field, Findings, Model } from './types.ts';

// The value words of a command's JSON Schema: what is checked when the command comes from outside, and what is not.

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
    value !== null && typeof value === 'object' && !Array.isArray(value);
const isNumber = (value: unknown): boolean => typeof value === 'number' && Number.isFinite(value);
const isCount = (value: unknown): boolean => Number.isInteger(value) && Number(value) >= 0;
const isTexts = (value: unknown): boolean => Array.isArray(value) && value.every((v) => typeof v === 'string');
const TYPES = ['string', 'integer', 'number', 'boolean', 'array', 'object', 'null'];

/** The checked words and the values they may have. */
const WORDS: Record<string, (value: unknown) => boolean> = {
    type: (value) => [value].flat().length > 0 && [value].flat().every((t) => TYPES.includes(String(t))),
    enum: (value) => Array.isArray(value) && value.length > 0,
    const: () => true,
    minimum: isNumber,
    maximum: isNumber,
    exclusiveMinimum: isNumber,
    exclusiveMaximum: isNumber,
    multipleOf: (value) => isNumber(value) && Number(value) > 0,
    minLength: isCount,
    maxLength: isCount,
    format: (value) => typeof value === 'string',
    minItems: isCount,
    maxItems: isCount,
    uniqueItems: (value) => typeof value === 'boolean',
    required: isTexts,
    properties: isObject,
    items: () => true,
};

/** Words that narrow a value and that no generator checks. */
const UNCHECKED = [
    'pattern',
    'allOf',
    'anyOf',
    'oneOf',
    'not',
    'if',
    'then',
    'else',
    '$ref',
    '$dynamicRef',
    'contains',
    'minContains',
    'maxContains',
    'prefixItems',
    'additionalItems',
    'unevaluatedItems',
    'additionalProperties',
    'unevaluatedProperties',
    'patternProperties',
    'propertyNames',
    'minProperties',
    'maxProperties',
    'dependencies',
    'dependentRequired',
    'dependentSchemas',
];

const admitsAll = (schema: unknown): boolean => schema === true || isObject(schema) && Object.keys(schema).length === 0;

/** The rule of a schema, with a finding per word that is not checked or has a value it cannot have. */
const ruleOf = (schema: unknown, at: string, found: Findings): Rule => {
    if (schema === undefined || admitsAll(schema)) return {};
    if (!isObject(schema)) {
        found.errors.push(`${at} has the schema ${JSON.stringify(schema)}, which is none a value can have`);
        return {};
    }
    const out: Json = {};
    for (const [word, value] of Object.entries(schema)) {
        if (UNCHECKED.includes(word) && !admitsAll(value)) {
            found.warnings.push(`${at} has "${word}", which is not checked`);
        } else if (word === 'format' && !['date', 'date-time'].includes(String(value))) {
            found.warnings.push(`${at} has the format "${value}", which is not checked`);
        } else if (word in WORDS && !WORDS[word](value)) {
            found.errors.push(`${at} has "${word}" with the value ${JSON.stringify(value)}`);
        } else if (word === 'items') {
            out[word] = ruleOf(value, `an item of ${at}`, found);
        } else if (word === 'properties') {
            out[word] = Object.fromEntries(
                Object.entries(value as Json).map(([name, s]) => [name, ruleOf(s, `"${name}" of ${at}`, found)]),
            );
        } else if (word in WORDS) out[word] = value;
    }
    return out;
};

/** Whether the rule asks for more than the types the input schema checks by itself. */
const asksMore = (rule: Rule): boolean => {
    const { type, items, properties, required, ...values } = rule;
    return Object.keys(values).length > 0 || Array.isArray(type) ||
        items !== undefined && (type !== 'array' || asksMore(items)) ||
        (properties !== undefined || required !== undefined) && type !== 'object' ||
        (required ?? []).some((name) => !Object.hasOwn(properties ?? {}, name)) ||
        Object.values(properties ?? {}).some(asksMore);
};

/** The identity is judged by its own rule (1002), so the words of its schema are not asked. */
const isIdentity = (aggregate: Aggregate, field: Field): boolean =>
    !aggregate.free && field.name === aggregate.identityField;

const planned = (aggregate: Aggregate, command: Command): Findings & { rules: Map<string, Rule> } => {
    const found: Findings = { errors: [], warnings: [] };
    const rules = new Map<string, Rule>();
    const { type: _type, properties: _properties, required: _required, ...root } = command.data.raw;
    for (const word of Object.keys(root)) {
        if (word in WORDS || UNCHECKED.includes(word) && !admitsAll(root[word])) {
            found.warnings.push(`its data has "${word}", which is not checked`);
        }
    }
    for (const field of command.data) {
        if (isIdentity(aggregate, field)) {
            for (const word of Object.keys(field.schema)) {
                if (word !== 'type' && (word in WORDS || UNCHECKED.includes(word))) {
                    found.warnings.push(`the identity "${field.name}" has "${word}", which is not checked`);
                }
            }
            continue;
        }
        const errors = found.errors.length;
        // The check of a typed field (0017) runs the pattern, so only a plain one is left unchecked.
        const { pattern, ...typed } = field.schema;
        const checked = pattern !== undefined && field.fieldType?.options.pattern !== undefined;
        const judged = ruleOf(checked ? typed : field.schema, `"${field.name}"`, found);
        // R15-86: a typed datetime has its own stored form, which the date-time format would widen again.
        const { format: _format, ...unformatted } = judged;
        const rule = field.schema['x-field-type'] === 'datetime' ? unformatted : judged;
        if (asksMore(rule)) rules.set(field.name, rule);
        if (!field.hasDefault || found.errors.length > errors) continue;
        const issues: Issue[] = [];
        judge(rule, field.schema['default'], [field.name], issues);
        if (issues.length > 0) {
            found.errors.push(
                `the default ${JSON.stringify(field.schema['default'])} of "${field.name}" ${issues[0].message}`,
            );
        }
    }
    const at = (text: string) => `core: command "${command.name}": ${text}`;
    return { rules, errors: found.errors.map(at), warnings: found.warnings.map(at) };
};

/** What a command from outside is judged by, per field. */
export const valueRules = (aggregate: Aggregate, command: Command): Map<string, Rule> =>
    planned(aggregate, command).rules;

export const valueFindings = (model: Model): Findings => {
    const all = model.aggregates().flatMap((a) => a.commands.map((c) => planned(a, c)));
    return { errors: all.flatMap((f) => f.errors), warnings: all.flatMap((f) => f.warnings) };
};
