// The lint of 0012 (uploads) over a resolved model.

import type { FeelNode } from '../feel/feel.ts';
import { ANNOTATION, parseSize, UPLOAD_KINDS, UPLOAD_MAX_LIMIT } from '../model/marks.ts';
import { planProcessManager } from '../model/pmPlan.ts';
import { conventional, planPolicy } from '../model/policyPlan.ts';
import type { Command, Event, Findings, Model } from '../model/types.ts';

/** The fields of an event that hold a file id: those a publishing command takes as a file part. */
export const eventUploadFields = (model: Model, event: Event): string[] =>
    (model.aggregate(event.boundedContext, event.aggregate)?.commands ?? [])
        .filter((c) => c.publishes.includes(event.name))
        .flatMap((c) => c.uploadFields().map((f) => f.name))
        .filter((name) => event.data.has(name));

/** E2 sits in the model factory, which sees the annotation on every kind of document. */
export const uploadFindings = (model: Model): Findings => {
    const errors: string[] = [];
    const warnings: string[] = [];
    const fail = (code: string, at: string, message: string) => errors.push(`0012-${code}: ${at}: ${message}`);

    for (const aggregate of model.aggregates()) {
        const marked = [
            ...aggregate.events.map((e) => ({ at: `event "${e.name}"`, fields: e.data.fields, command: false })),
            ...aggregate.commands.map((c) => ({ at: `command "${c.name}"`, fields: c.data.fields, command: true })),
        ];
        for (const { at: where, fields, command } of marked) {
            for (const field of fields) {
                const annotations = field.annotations;
                const kind = annotations[ANNOTATION.upload];
                const max = annotations[ANNOTATION.uploadMax];
                const at = `${where}: "${field.name}"`;
                if (kind === undefined) {
                    if (max !== undefined) fail('E1', at, 'upload-max without an upload annotation');
                    continue;
                }
                if (!command) fail('E1', at, 'an upload annotation belongs on a command data property');
                if (field.jsonType !== 'string') {
                    fail('E1', at, `an upload field is a string (the file id), not ${field.jsonType}`);
                }
                if (!(UPLOAD_KINDS as string[]).includes(kind)) {
                    fail('E1', at, `the kind "${kind}" is none of ${UPLOAD_KINDS.join(', ')}`);
                }
                if (field.dataClass === 'secret') fail('E4', at, 'an upload field is never secret');
                if (max === undefined) warnings.push(`0012-W1: ${at}: no upload-max, the default 10MB applies`);
                else {
                    const size = parseSize(max);
                    if (size === null || size > UPLOAD_MAX_LIMIT) {
                        fail('E5', at, `upload-max "${max}" is not a size with a unit up to 100MB`);
                    }
                }
                if (kind === 'any') warnings.push(`0012-W2: ${at}: the kind any accepts any content`);
            }
        }
    }

    const fromEvent = (node: FeelNode | undefined, root: string | null): string | null => {
        if (node === undefined) return null;
        if (root === null && node.t === 'id') return node.name;
        if (root !== null && node.t === 'path' && node.target.t === 'id' && node.target.name === root) {
            return node.property;
        }
        return null;
    };
    const judge = (at: string, command: Command, event: Event, source: (field: string) => string | null) => {
        const allowed = eventUploadFields(model, event);
        for (const field of command.uploadFields()) {
            const from = source(field.name);
            if (from === null || !allowed.includes(from)) {
                fail(
                    'E3',
                    at,
                    `"${field.name}" of "${command.name}" is filled from ${
                        from === null ? 'no field' : `"${from}"`
                    } of "${event.name}", not from an upload field of it`,
                );
            }
        }
    };
    // Refused by name: this generator builds the local file store only.
    for (const command of model.aggregates().flatMap((a) => a.commands)) {
        const store = command.uploadStore ?? 'local';
        if (command.uploadFields().length > 0 && store !== 'local') {
            fail(
                'E6',
                `command "${command.name}"`,
                `upload-store "${store}" is not built by this generator; use local`,
            );
        }
    }

    for (const policy of model.policies) {
        const { plan } = planPolicy(policy, model);
        for (const { aggregate, event } of plan.handles) {
            for (const { command } of plan.emits) {
                judge(
                    `policy "${policy.name}"`,
                    command,
                    event,
                    (field) =>
                        plan.mapping.size > 0
                            ? fromEvent(plan.mapping.get(field), null)
                            : conventional(aggregate, event, field)?.name ?? null,
                );
            }
        }
    }
    for (const pm of model.processManagers) {
        const { plan } = planProcessManager(pm, model);
        for (const reaction of plan?.reactions ?? []) {
            const event = plan?.feed.find((e) => e.type === reaction.eventType);
            for (const { command, value } of reaction.emits) {
                if (command.uploadFields().length === 0) continue;
                const maps = value.kind === 'map' ? [value.fields] : value.kind === 'if' ? branches(value) : [];
                if (event === undefined) {
                    fail('E3', `process manager "${pm.name}"`, `a timer fills the upload fields of "${command.name}"`);
                    continue;
                }
                for (const fields of maps) {
                    judge(`process manager "${pm.name}"`, command, event, (f) => fromEvent(fields.get(f), 'event'));
                }
            }
        }
    }

    return { errors, warnings };
};

type EmitValue = NonNullable<
    ReturnType<typeof planProcessManager>['plan']
>['reactions'][number]['emits'][number]['value'];
const branches = (value: EmitValue): Map<string, FeelNode>[] =>
    value.kind === 'map'
        ? [value.fields]
        : value.kind === 'if'
        ? [...branches(value.then), ...branches(value.else)]
        : [];
