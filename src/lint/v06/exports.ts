// The lints of the export door (0008 export amendment): 0008-E9 to E12, W4, W5; the codes and their owner are in
// ../v06Codes.ts. The reading of the annotations and the PDF template lives here, so the generator reads them alike.

import { parse } from '@std/yaml';
import { ANY, type FeelScope, readFeel } from '../../feel/feel.ts';
import { CALLER } from '../../model/callers.ts';
import { ANNOTATION } from '../../model/marks.ts';
import { searchConfig } from '../../model/queryPlan.ts';
import type { BoundedContext, Findings, Model, Query, ReadModel } from '../../model/types.ts';
import { objectOf } from '../accessRules.ts';
import type { V06Lint } from '../v06Rules.ts';

/** The formats an export may name. */
export const EXPORT_FORMATS = ['csv', 'json', 'pdf'] as const;

/** EXPORT_MAX_ROWS, EXPORT_MAX_ROWS_LIMIT, EXPORT_PDF_MAX_ROWS (section C). */
export const EXPORT_MAX_ROWS = 100_000;
export const EXPORT_MAX_ROWS_LIMIT = 1_000_000;
export const EXPORT_PDF_MAX_ROWS = 5_000;

/** An exportable query with its read model and context. */
export interface Exported {
    context: BoundedContext;
    query: Query;
    readModel: ReadModel | null;
}

const exportMark = (query: Query): string | undefined => query.annotations[ANNOTATION.export];

/** Every query with `esdm-extensions.io/export`, in model order. */
export const exportedQueries = (model: Model): Exported[] =>
    model.boundedContexts.flatMap((context) =>
        context.queries.filter((query) => exportMark(query) !== undefined).map((query) => ({
            context,
            query,
            readModel: context.readModel(query.readModel),
        }))
    );

/** The formats of `export`, as written (a comma list). */
export const exportFormats = (query: Query): string[] =>
    (exportMark(query) ?? '').split(',').map((part) => part.trim()).filter((part) => part !== '');

/** `export-max` as a number, EXPORT_MAX_ROWS without it, null when it is no whole number above 0. */
export const exportMax = (query: Query): number | null => {
    const text = query.annotations[ANNOTATION.exportMax];
    if (text === undefined) return EXPORT_MAX_ROWS;
    return /^[1-9]\d*$/.test(text.trim()) ? Number(text.trim()) : null;
};

/** The template file of `export-pdf`: relative to the folder above the model; null without a model folder. */
export const pdfTemplateFile = (model: Model, query: Query): string | null => {
    const path = query.annotations[ANNOTATION.exportPdf];
    const dir = model.v06.modelDir;
    if (path === undefined || dir === null) return null;
    return `${dir.replace(/\/+$/, '')}/../${path}`;
};

/** The parsed template of `export-pdf`, or the reason it cannot be read. */
export const readPdfTemplate = (
    model: Model,
    query: Query,
): { template: Record<string, unknown> } | { error: string } => {
    const file = pdfTemplateFile(model, query);
    if (file === null) return { error: 'no template' };
    let text: string;
    try {
        text = Deno.readTextFileSync(file);
    } catch {
        return { error: `the template ${query.annotations[ANNOTATION.exportPdf]} does not exist` };
    }
    try {
        const doc = parse(text);
        if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
            return { error: 'the template is no mapping' };
        }
        return { template: doc as Record<string, unknown> };
    } catch (error) {
        return { error: `the template is no YAML: ${(error as Error).message.split('\n')[0]}` };
    }
};

const HOLE = /\{\{([\s\S]*?)\}\}/g;

/** The name a hole's bare `now` is read as: `now` alone is the export time, while FEEL knows only `now()`. */
export const NOW_NAME = 'exportTime';

/** A hole with its bare `now` (not the call `now()`) renamed to {@linkcode NOW_NAME}. */
export const holeSource = (hole: string): string => hole.replace(/\bnow\b(?!\s*\()/g, NOW_NAME);

/** E12: the holes of a text, each one 0002 expression over the scope. */
const holeErrors = (text: unknown, scope: FeelScope, where: string): string[] => {
    if (typeof text !== 'string') return [`${where} is no text`];
    const errors: string[] = [];
    for (const [, hole] of text.matchAll(HOLE)) {
        const { errors: found } = readFeel(holeSource(hole.trim()), scope, 'value');
        if (found.length > 0) errors.push(`${where}: the hole "{{${hole}}}" is no expression of 0002: ${found[0]}`);
    }
    if (text.replace(HOLE, '').includes('{{')) errors.push(`${where}: a hole is not closed`);
    return errors;
};

/** E12: the shape of a template and its holes. */
export const templateErrors = (template: Record<string, unknown>, readModel: ReadModel | null): string[] => {
    const errors: string[] = [];
    const texts: FeelScope = { params: ANY, caller: CALLER, [NOW_NAME]: { is: 'string' }, total: { is: 'number' } };
    const footer: FeelScope = { ...texts, page: { is: 'number' }, pages: { is: 'number' } };
    const rowScope: FeelScope = { row: readModel === null ? ANY : objectOf(readModel.columns.fields) };
    const locales = template.locales;
    const fallback = template['default-locale'];
    if (typeof fallback !== 'string' || fallback === '') errors.push('no default-locale');
    if (locales === null || typeof locales !== 'object' || Array.isArray(locales)) {
        errors.push('no locales');
    } else {
        if (typeof fallback === 'string' && fallback !== '' && !(fallback in locales)) {
            errors.push(`the default-locale "${fallback}" is no locale of the template`);
        }
        for (const [locale, entry] of Object.entries(locales as Record<string, unknown>)) {
            const of = (entry ?? {}) as Record<string, unknown>;
            if (typeof of.title !== 'string') errors.push(`the locale "${locale}" has no title`);
            for (const key of ['title', 'header', 'footer', 'empty']) {
                if (of[key] === undefined) continue;
                errors.push(...holeErrors(of[key], key === 'footer' ? footer : texts, `${locale}.${key}`));
            }
        }
    }
    const { table, fields } = template;
    if ((table === undefined) === (fields === undefined)) errors.push('it needs exactly one of table and fields');
    for (const [key, list] of [['table', table], ['fields', fields]] as const) {
        if (list === undefined) continue;
        if (!Array.isArray(list)) {
            errors.push(`${key} is no list`);
            continue;
        }
        list.forEach((item, i) => {
            const from = (item as Record<string, unknown> | null)?.from;
            if (typeof from !== 'string') {
                errors.push(`${key}[${i}] has no from`);
                return;
            }
            const { errors: found } = readFeel(from, rowScope, 'value');
            if (found.length > 0) errors.push(`${key}[${i}].from "${from}" is no expression of 0002: ${found[0]}`);
        });
    }
    return errors;
};

/** W4: whether an event that feeds the read model holds a personal value of one of its columns. */
export const joinsPersonal = (model: Model, readModel: ReadModel): boolean =>
    readModel.projections.some((projection) => {
        const event = model.event(projection);
        return event !== null &&
            readModel.columns.fields.some((column) => event.data.field(column.name)?.dataClass === 'personal');
    });

const findings = (model: Model): Findings => {
    const errors: string[] = [];
    const warnings: string[] = [];
    for (const { query, readModel } of exportedQueries(model)) {
        const at = `query "${query.name}"`;
        const formats = exportFormats(query);
        if (formats.length === 0) errors.push(`0008-E9: ${at}: export names no format`);
        for (const format of formats) {
            if (!(EXPORT_FORMATS as readonly string[]).includes(format)) {
                errors.push(`0008-E9: ${at}: export names "${format}", not one of csv, json, pdf`);
            }
        }
        if (!query.isList) errors.push(`0008-E10: ${at}: export on a query that answers one row`);
        else if (readModel !== null && searchConfig(readModel) !== null) {
            errors.push(`0008-E10: ${at}: export on a search query, whose ranked rows have no keyset`);
        }
        const pdf = formats.includes('pdf');
        const max = exportMax(query);
        const pdfPath = query.annotations[ANNOTATION.exportPdf];
        if (max === null) {
            errors.push(`0008-E11: ${at}: export-max "${query.annotations[ANNOTATION.exportMax]}" is no whole number`);
        } else if (max > EXPORT_MAX_ROWS_LIMIT) {
            errors.push(`0008-E11: ${at}: export-max ${max} is above ${EXPORT_MAX_ROWS_LIMIT}`);
        } else if (pdf && query.annotations[ANNOTATION.exportMax] !== undefined && max > EXPORT_PDF_MAX_ROWS) {
            errors.push(`0008-E11: ${at}: export-max ${max} is above ${EXPORT_PDF_MAX_ROWS}, the most a pdf holds`);
        }
        if (pdf && pdfPath === undefined) {
            errors.push(`0008-E11: ${at}: the format pdf needs export-pdf`);
        } else if (pdfPath !== undefined && model.v06.modelDir !== null) {
            const read = readPdfTemplate(model, query);
            if ('error' in read) errors.push(`0008-E11: ${at}: export-pdf: ${read.error}`);
            else {
                for (const problem of templateErrors(read.template, readModel)) {
                    errors.push(`0008-E12: ${at}: template ${pdfPath}: ${problem}`);
                }
            }
        }
        if (readModel !== null && joinsPersonal(model, readModel)) {
            warnings.push(`0008-W4: ${at}: the export copies personal values out of reach of forget`);
        }
        if (query.door.actors === null) {
            warnings.push(`0008-W5: ${at}: the export is public: anyone may copy every row`);
        }
    }
    return { errors, warnings };
};

export const exportsLint: V06Lint = {
    findings,
    placement: (kind, at, annotations) =>
        kind !== 'query' && annotations[ANNOTATION.export] !== undefined
            ? [`0008-E10: ${kind} "${at}": export is only for a list query`]
            : [],
};
