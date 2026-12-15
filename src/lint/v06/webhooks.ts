// The lints of Outbound webhooks (0015, R17-49, R17-50): 0015-E1, E3, E4 and E5; the codes are in ../v06Codes.ts.

import { ANNOTATION, ANONYMOUS_ACTOR } from '../../model/marks.ts';
import type { Event, Findings, Model } from '../../model/types.ts';
import type { V06Lint } from '../v06Rules.ts';

const list = (text: string | undefined): string[] =>
    (text ?? '').split(',').map((name) => name.trim()).filter((name) => name !== '');

/** R17-49: the events marked `delivers: "true"` and those the domain lists as `<aggregate>.<event>`, in model order. */
export const deliverableEvents = (model: Model): Event[] => {
    const named = new Set(list(model.annotations[ANNOTATION.delivers]));
    return model.aggregates().flatMap((aggregate) =>
        aggregate.events.filter((event) =>
            event.annotations[ANNOTATION.delivers]?.trim() === 'true' || named.has(`${aggregate.name}.${event.name}`)
        )
    );
};

/** R17-44: the notifications of the model the domain lists as `notification.<name>`, in list order. */
export const deliveredNotifications = (model: Model): string[] => {
    const names = new Set(model.v06.notifications.map((doc) => String(doc['name'] ?? '')));
    return list(model.annotations[ANNOTATION.delivers]).flatMap((entry) => {
        const [kind, name, ...rest] = entry.split('.');
        return kind === 'notification' && name !== undefined && rest.length === 0 && names.has(name) ? [name] : [];
    });
};

/** The actors of `webhook-actors`; null without the annotation (then the app has no webhook door, R17-50). */
export const webhookActors = (model: Model): string[] | null => {
    const text = model.annotations[ANNOTATION.webhookActors];
    return text === undefined ? null : list(text);
};

const findings = (model: Model): Findings => {
    const out: Findings = { errors: [], warnings: [] };
    const at = `domain "${model.domain}"`;
    const notifications = new Set(model.v06.notifications.map((doc) => String(doc['name'] ?? '')));
    for (const name of list(model.annotations[ANNOTATION.delivers])) {
        const [aggregate, event, ...rest] = name.split('.');
        const found = rest.length === 0 && event !== undefined &&
            (model.aggregates().some((a) => a.name === aggregate && a.events.some((e) => e.name === event)) ||
                // R17-44: a notification with a webhook channel is delivered as `notification.<name>`.
                (aggregate === 'notification' && notifications.has(event)));
        if (!found) out.errors.push(`0015-E1: ${at}: delivers names "${name}", which is no <aggregate>.<event>`);
    }
    const actors = webhookActors(model);
    if (actors !== null) {
        const known = new Set(model.actors.map((actor) => actor.name));
        for (const actor of actors) {
            if (actor === ANONYMOUS_ACTOR) {
                out.errors.push(`0015-E5: ${at}: webhook-actors holds anonymous; a webhook has an owner`);
            } else if (!known.has(actor)) {
                out.errors.push(`0015-E5: ${at}: webhook-actors names "${actor}", which is no actor`);
            }
        }
        if (actors.length === 0) out.errors.push(`0015-E5: ${at}: webhook-actors names no actor`);
    }
    if (deliverableEvents(model).length > 0) {
        if (actors === null && model.annotations[ANNOTATION.streamActors] === undefined) {
            out.errors.push(
                `0015-E4: ${at}: events are deliverable, but neither webhook-actors nor stream-actors opens a door`,
            );
        }
        if (actors !== null && model.auth.config == null) {
            out.errors.push(`0015-E4: ${at}: webhook-actors needs the token config of 0004 (auth.yaml)`);
        }
    }
    if (deliveredNotifications(model).length > 0) {
        if (actors === null) {
            out.errors.push(
                `0015-E4: ${at}: notifications are deliverable, but no webhook-actors opens the webhook doors`,
            );
        } else if (deliverableEvents(model).length === 0 && model.auth.config == null) {
            out.errors.push(`0015-E4: ${at}: webhook-actors needs the token config of 0004 (auth.yaml)`);
        }
    }
    return out;
};

const placement = (kind: string, at: string, annotations: Record<string, string>): string[] =>
    annotations[ANNOTATION.delivers] !== undefined && kind !== 'event' && kind !== 'domain'
        ? [`0015-E3: ${at}: delivers sits on an event or the domain only`]
        : [];

export const webhooksLint: V06Lint = { findings, placement };
