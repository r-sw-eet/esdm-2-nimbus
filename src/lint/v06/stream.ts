// The lints of Live app events (0016, R17-67): 0016-E2 and E4; the codes are in ../v06Codes.ts.

import { type FeelNode, readFeel } from '../../feel/feel.ts';
import { CALLER } from '../../model/callers.ts';
import { ANNOTATION, ANONYMOUS_ACTOR } from '../../model/marks.ts';
import type { Findings, Model } from '../../model/types.ts';
import type { V06Lint } from '../v06Rules.ts';
import { deliverableEvents } from './webhooks.ts';

const list = (text: string): string[] => text.split(',').map((name) => name.trim()).filter((name) => name !== '');

/** The actors of `stream-actors`; null without the annotation (then the app has no stream door, R17-67). */
export const streamActors = (model: Model): string[] | null => {
    const text = model.annotations[ANNOTATION.streamActors];
    return text === undefined ? null : list(text);
};

/** The `stream-access` rule of the domain (R17-73), null without one. */
export const streamAccess = (model: Model): string | null => {
    const text = model.annotations[ANNOTATION.streamAccess]?.trim();
    return text === undefined || text === '' ? null : text;
};

/** R17-73: the rule read as a FEEL predicate over `event` (the envelope) and `caller`. */
export const readStreamAccess = (rule: string): { node: FeelNode | null; errors: string[] } =>
    readFeel(rule, { event: { is: 'object', of: null }, caller: CALLER }, 'predicate');

/** Whether the model has something to stream: deliverable events or a 0020 notification document. */
export const hasStreamContent = (model: Model): boolean =>
    deliverableEvents(model).length > 0 || (model.v06?.notifications.length ?? 0) > 0;

/** R17-67: the stream door exists when the domain names `stream-actors` and there is something to stream. */
export const usesStream = (model: Model): boolean => streamActors(model) !== null && hasStreamContent(model);

const findings = (model: Model): Findings => {
    const out: Findings = { errors: [], warnings: [] };
    if (!usesStream(model)) return out;
    const at = `domain "${model.domain}"`;
    const actors = streamActors(model)!;
    const known = new Set(model.actors.map((actor) => actor.name));
    if (actors.length === 0) out.errors.push(`0016-E2: ${at}: stream-actors names no actor`);
    for (const actor of actors) {
        if (actor !== ANONYMOUS_ACTOR && !known.has(actor)) {
            out.errors.push(`0016-E2: ${at}: stream-actors names "${actor}", which is no actor`);
        }
    }
    if (actors.some((actor) => actor !== ANONYMOUS_ACTOR) && model.auth.config == null) {
        out.errors.push(`0016-E2: ${at}: stream-actors needs the token config of 0004 (auth.yaml)`);
    }
    const rule = streamAccess(model);
    if (rule !== null) {
        for (const error of readStreamAccess(rule).errors) {
            out.errors.push(`0016-E2: ${at}: stream-access is no rule over event and caller: ${error}`);
        }
    }
    for (const context of model.boundedContexts) {
        if (context.name === 'events' && context.queries.some((query) => query.name === 'stream')) {
            out.errors.push(
                '0016-E4: bounded context "events": the query "stream" takes the path of the stream door /events/stream',
            );
        }
    }
    return out;
};

export const streamLint: V06Lint = { findings, placement: () => [] };
