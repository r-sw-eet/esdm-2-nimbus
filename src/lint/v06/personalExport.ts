// The lints of Personal data export (0019, R17-121, R17-127): 0019-E1, E2, E3 and W2; the codes are in ../v06Codes.ts.

import { type FeelScope, readFeel } from '../../feel/feel.ts';
import { CALLER } from '../../model/callers.ts';
import { ANNOTATION, ANONYMOUS_ACTOR } from '../../model/marks.ts';
import type { Findings, Model } from '../../model/types.ts';
import { namesOf } from '../accessRules.ts';
import type { V06Lint } from '../v06Rules.ts';

/** The rule of an absent `personal-export-access` (R17-121). */
export const OWN_SUBJECT_RULE = 'subject = caller.subject';

/** The roots `personal-export-access` reads. */
export const PERSONAL_EXPORT_SCOPE: FeelScope = { subject: { is: 'string' }, caller: CALLER };

/** The generated context and aggregate of the export record (R17-127). */
export const PRIVACY_CONTEXT = 'privacy';
export const PRIVACY_AGGREGATE = 'personal-export';

const list = (text: string): string[] => text.split(',').map((name) => name.trim()).filter((name) => name !== '');

/** The actors of `personal-export`; null without the annotation (then the app has no door, R17-121). */
export const personalExportActors = (model: Model): string[] | null => {
    const text = model.annotations[ANNOTATION.personalExport];
    return text === undefined ? null : list(text);
};

/** The text of `personal-export-access`, or the default rule. */
export const personalExportRule = (model: Model): string =>
    model.annotations[ANNOTATION.personalExportAccess]?.trim() || OWN_SUBJECT_RULE;

const findings = (model: Model): Findings => {
    const out: Findings = { errors: [], warnings: [] };
    const actors = personalExportActors(model);
    if (actors === null) return out;
    const at = `domain "${model.domain}"`;
    const known = new Set(model.actors.map((actor) => actor.name));
    if (actors.length === 0) out.errors.push(`0019-E1: ${at}: personal-export names no actor`);
    for (const actor of actors) {
        if (actor === '*' || actor === ANONYMOUS_ACTOR) {
            out.errors.push(`0019-E1: ${at}: personal-export holds "${actor}"; the door needs a named actor`);
        } else if (!known.has(actor)) {
            out.errors.push(`0019-E1: ${at}: personal-export names "${actor}", which is no actor`);
        }
    }
    const text = model.annotations[ANNOTATION.personalExportAccess];
    if (text !== undefined) {
        const { node, errors } = readFeel(text, PERSONAL_EXPORT_SCOPE, 'predicate');
        for (const error of errors) out.errors.push(`0019-E2: ${at}: personal-export-access "${text}": ${error}`);
        if (node !== null && errors.length === 0 && !namesOf(node).includes('subject')) {
            out.warnings.push(
                `0019-W2: ${at}: personal-export-access does not read subject; every listed caller exports anyone`,
            );
        }
    }
    for (const context of model.boundedContexts) {
        if (context.name === PRIVACY_CONTEXT) {
            out.errors.push(`0019-E3: bounded-context "${context.name}": the name is the export record's`);
        }
    }
    for (const aggregate of model.aggregates()) {
        if (aggregate.name === PRIVACY_CONTEXT || aggregate.name === PRIVACY_AGGREGATE) {
            out.errors.push(`0019-E3: aggregate "${aggregate.name}": the name is the export record's`);
        }
    }
    return out;
};

const placement = (kind: string, at: string, annotations: Record<string, string>): string[] =>
    kind !== 'domain' &&
        (annotations[ANNOTATION.personalExport] !== undefined ||
            annotations[ANNOTATION.personalExportAccess] !== undefined)
        ? [`0019-E1: ${at}: personal-export sits on the domain only`]
        : [];

export const personalExportLint: V06Lint = { findings, placement };
