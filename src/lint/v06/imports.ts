// The lints of the bulk import (1004 amendment): 1004-E3 to E7, W1, W2; the codes and their owner are in ../v06Codes.ts.
// The reading of `import`, `import-key` and `column` lives here, so the generator reads them alike.

import { ANNOTATION } from '../../model/marks.ts';
import type { Aggregate, BoundedContext, Command, Field, Findings, Model } from '../../model/types.ts';
import type { V06Lint } from '../v06Rules.ts';

/** The modes an import may name. */
export const IMPORT_MODES = ['each', 'all'] as const;

/** IMPORT_MAX_BYTES, IMPORT_MAX_ROWS, IMPORT_ATOMIC_MAX_ROWS, IMPORT_RETRIES (section C). */
export const IMPORT_MAX_BYTES = 10_000_000;
export const IMPORT_MAX_ROWS = 10_000;
export const IMPORT_ATOMIC_MAX_ROWS = 1_000;
export const IMPORT_RETRIES = 3;

/** The prefix of a custom field's column (0003 section 8). */
export const CUSTOM_COLUMN = 'cf.';

/** An importable command with its aggregate and context. */
export interface Imported {
    context: BoundedContext;
    aggregate: Aggregate;
    command: Command;
}

const importMark = (command: Command): string | undefined => command.annotations[ANNOTATION.import];

/** Whether a command has `esdm-extensions.io/import`. */
export const importable = (command: Command): boolean => importMark(command) !== undefined;

/** Every command with `esdm-extensions.io/import`, in model order. */
export const importedCommands = (model: Model): Imported[] =>
    model.boundedContexts.flatMap((context) =>
        context.aggregates.flatMap((aggregate) =>
            aggregate.commands.filter(importable).map((command) => ({ context, aggregate, command }))
        )
    );

/** The modes of `import` as written (a comma list); the first is the default. */
export const importModes = (command: Command): string[] =>
    (importMark(command) ?? '').split(',').map((part) => part.trim()).filter((part) => part !== '');

/** The field `import-key` names, as written; null without the annotation. */
export const importKey = (command: Command): string | null => {
    const key = command.annotations[ANNOTATION.importKey];
    return key === undefined ? null : key.trim();
};

/** A field's column in a file: `esdm-extensions.io/column`, else the field name (R17-130). */
export const columnOf = (field: Field): string => {
    const named = field.annotations[ANNOTATION.column];
    return typeof named === 'string' && named.trim() !== '' ? named.trim() : field.name;
};

/** The fields an import fills: every field of the command but an upload (an import carries no files). */
export const importFields = (command: Command): Field[] => [...command.data].filter((field) => field.upload === null);

/** E6: the column names of some fields: twice, `cf.` at the start, or a `,` inside. */
const columnErrors = (fields: Field[], at: string): string[] => {
    const errors: string[] = [];
    const seen = new Map<string, string>();
    for (const field of fields) {
        const column = columnOf(field);
        const first = seen.get(column);
        if (first !== undefined) {
            errors.push(`1004-E6: ${at}: the fields "${first}" and "${field.name}" have the same column "${column}"`);
        } else seen.set(column, field.name);
        if (column.startsWith(CUSTOM_COLUMN)) {
            errors.push(`1004-E6: ${at}: the column "${column}" of "${field.name}" starts with ${CUSTOM_COLUMN}`);
        }
        if (column.includes(',')) errors.push(`1004-E6: ${at}: the column "${column}" of "${field.name}" holds a ","`);
    }
    return errors;
};

/** Whether some field names its column: only then is a document asked (R17-3). */
const named = (fields: Iterable<Field>): boolean =>
    [...fields].some((field) => field.annotations[ANNOTATION.column] !== undefined);

const keyErrors = (command: Command, at: string): string[] => {
    const key = importKey(command);
    if (key === null) return [];
    if (!importable(command)) return [`1004-E5: ${at}: import-key without import`];
    const field = command.data.field(key);
    if (field === null) return [`1004-E5: ${at}: import-key "${key}" is no field of the command`];
    const fits = field.required && (field.jsonType === 'string' || field.jsonType === 'integer') &&
        field.dataClass === 'none';
    return fits ? [] : [`1004-E5: ${at}: import-key "${key}" is no required string or integer field of class none`];
};

const commandFindings = (command: Command, errors: string[], warnings: string[]): void => {
    const at = `command "${command.name}"`;
    errors.push(...keyErrors(command, at));
    if (importable(command) || named(command.data)) errors.push(...columnErrors(importFields(command), at));
    if (!importable(command)) return;
    const modes = importModes(command);
    if (modes.length === 0) errors.push(`1004-E3: ${at}: import names no mode`);
    modes.forEach((mode, i) => {
        if (!(IMPORT_MODES as readonly string[]).includes(mode)) {
            errors.push(`1004-E3: ${at}: import names "${mode}", not one of each, all`);
        } else if (modes.indexOf(mode) !== i) errors.push(`1004-E3: ${at}: import names "${mode}" twice`);
    });
    for (const field of command.data) {
        if (field.upload !== null) {
            errors.push(`1004-E4: ${at}: import on a command with the upload field "${field.name}"`);
        } else if (field.dataClass === 'secret') {
            errors.push(`1004-E4: ${at}: import on a command with the secret field "${field.name}"`);
        }
    }
    if (importKey(command) === null) {
        warnings.push(`1004-W1: ${at}: no import-key, so a repeated import is safe only in the same row order`);
    }
    if (command.door.actors === null) {
        warnings.push(`1004-W2: ${at}: the import is public: anyone may store thousands of rows at once`);
    }
};

const findings = (model: Model): Findings => {
    const errors: string[] = [];
    const warnings: string[] = [];
    for (const aggregate of model.aggregates()) {
        for (const command of aggregate.commands) commandFindings(command, errors, warnings);
    }
    for (const readModel of model.boundedContexts.flatMap((context) => context.readModels)) {
        if (named(readModel.columns.fields)) {
            errors.push(...columnErrors(readModel.columns.fields, `read model "${readModel.name}"`));
        }
    }
    return { errors, warnings };
};

export const importsLint: V06Lint = {
    findings,
    placement: (kind, at, annotations) =>
        kind !== 'command' &&
            (annotations[ANNOTATION.import] !== undefined || annotations[ANNOTATION.importKey] !== undefined)
            ? [`1004-E7: ${kind} "${at}": import is only for a command`]
            : [],
};
