// The lint of 0017 (field types and named types) over a resolved model.

import {
    checkProblems,
    COMMON,
    fieldOptions,
    type FieldTypeName,
    isFieldType,
    limitProblems,
    loosened,
    type NamedFieldType,
    patternProblem,
    selectProblems,
    shapeProblem,
    strayKeys,
    TYPE_OPTIONS,
    typed,
    valueType,
} from '../model/fieldTypes.ts';
import type { Field, Findings, Model } from '../model/types.ts';
import { schemaType } from '../feel/feel.ts';

const KEBAB = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
/** Types whose value is usually about a person (0017 §6). */
const PERSONAL_TYPES = ['email', 'phone', 'user', 'location'];

type Fail = (code: string, at: string, message: string) => void;

export const fieldTypeFindings = (model: Model): Findings => {
    const errors: string[] = [];
    const warnings: string[] = [];
    const fail: Fail = (code, at, message) => errors.push(`0017-${code}: ${at}: ${message}`);
    const actors = model.actors.length === 0 ? null : model.actors.map((a) => a.name);
    const aggregates = model.aggregates().filter((a) => !a.free).map((a) => a.name);

    for (const [name, type] of model.fieldTypes) namedFindings(name, type, aggregates, actors, fail);

    const visit = (at: string, field: Field): void => {
        field.nested.forEach((inner) => visit(`${at}.${inner.name}`, inner));
        const name = field.fieldTypeName;
        if (name === null) return;
        const named = model.fieldTypes.get(name) ?? null;
        const base = named === null ? name : named.base;
        if (!isFieldType(base)) {
            if (named === null) {
                fail('E1', at, `x-field-type "${name}" names no type of 0017 and no named type of the model`);
            }
            return;
        }
        const shape = shapeProblem(base, field.schema);
        if (shape !== null) fail('E2', at, shape);
        for (const key of strayKeys(base, field.schema)) fail('E3', at, `a ${base} field takes no "${key}"`);
        const own = fieldOptions(base, field.schema);
        for (const problem of limitProblems(base, own, actors)) fail('E3', at, problem);
        const options = { ...(named?.options ?? {}), ...own };
        if (base === 'select' || base === 'multi-select') {
            const enumValues = base === 'select'
                ? field.schema['enum']
                : (field.schema['items'] as Record<string, unknown> | undefined)?.['enum'];
            for (const problem of selectProblems(options['options'], Array.isArray(enumValues) ? enumValues : null)) {
                fail('E4', at, problem);
            }
        }
        if (base === 'link' && !aggregates.includes(String(options['to']))) {
            fail('E5', at, `the link leads to "${options['to'] ?? ''}", which is no aggregate of the domain`);
        }
        if (typeof own['pattern'] === 'string') {
            const problem = patternProblem(own['pattern']);
            if (problem !== null) fail('E6', at, `the pattern "${own['pattern']}" ${problem}`);
        }
        if (own['check'] !== undefined) {
            for (const problem of checkProblems(own['check'], schemaType(field.schema))) {
                fail('E6', at, `x-check "${own['check']}": ${problem}`);
            }
        }
        if (named !== null) {
            for (const option of loosened(typed(named.options), typed(own))) {
                fail('E7', at, `${option} loosens the named type "${named.name}"; a field may only tighten it`);
            }
        }
        if (PERSONAL_TYPES.includes(base) && field.dataClass === 'none') {
            warnings.push(`0017-W1: ${at}: a ${base} field is usually personal, and it is marked x-data-class: none`);
        }
    };

    for (const aggregate of model.aggregates()) {
        aggregate.state.fields.forEach((f) => visit(`aggregate "${aggregate.name}": "${f.name}"`, f));
        for (const c of aggregate.commands) c.data.fields.forEach((f) => visit(`command "${c.name}": "${f.name}"`, f));
        for (const e of aggregate.events) e.data.fields.forEach((f) => visit(`event "${e.name}": "${f.name}"`, f));
    }
    for (const context of model.boundedContexts) {
        for (const r of context.readModels) {
            r.columns.fields.forEach((f) => visit(`read model "${r.name}": "${f.name}"`, f));
        }
    }

    return { errors, warnings };
};

/** The lint of one named type of `<domain>.fieldtypes.yaml`. */
const namedFindings = (
    name: string,
    type: NamedFieldType,
    aggregates: string[],
    actors: string[] | null,
    fail: Fail,
): void => {
    const at = `field-types "${name}"`;
    if (isFieldType(name)) fail('E7', at, 'the name is a type of 0017; a named type takes a name of its own');
    else if (!KEBAB.test(name)) fail('E7', at, 'the name is not lower-case kebab-case');
    if (!isFieldType(type.base)) {
        fail(
            'E7',
            at,
            `the base "${type.base}" is no type of 0017${type.base === '' ? '' : ' (never another named type)'}`,
        );
        return;
    }
    const base: FieldTypeName = type.base;
    for (const key of Object.keys(type.options).filter((k) => ![...TYPE_OPTIONS[base], ...COMMON].includes(k))) {
        fail('E3', at, `a ${base} type takes no "${key}"`);
    }
    for (const problem of limitProblems(base, type.options, actors)) fail('E3', at, problem);
    if (base === 'select' || base === 'multi-select') {
        for (const problem of selectProblems(type.options['options'], undefined)) fail('E4', at, problem);
    }
    if (base === 'link' && !aggregates.includes(String(type.options['to']))) {
        fail('E5', at, `the link leads to "${type.options['to'] ?? ''}", which is no aggregate of the domain`);
    }
    if (type.options['pattern'] !== undefined) {
        const problem = typeof type.options['pattern'] === 'string'
            ? patternProblem(type.options['pattern'])
            : 'is not a text';
        if (problem !== null) fail('E6', at, `the pattern "${type.options['pattern']}" ${problem}`);
    }
    if (type.options['check'] !== undefined) {
        for (const problem of checkProblems(type.options['check'], valueType(base, type.options['many'] === true))) {
            fail('E6', at, `check "${type.options['check']}": ${problem}`);
        }
    }
};
