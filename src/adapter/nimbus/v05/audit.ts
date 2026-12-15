// The audit log (R16-3, R16-28 to R16-34): the record doors of aggregates with `audit`, the caller door of a domain
// with `audit-callers`, the audit index fed by its own subscription, and `ops rebuild-audit-index`.

import { type FeelScope, readFeel } from '../../../feel/feel.ts';
import { objectOf } from '../../../lint/accessRules.ts';
import { CALLER } from '../../../model/callers.ts';
import type { Aggregate, Field, Model } from '../../../model/types.ts';
import { camel, studly } from '../../../support/str.ts';
import { compileFeel } from '../feelTs.ts';
import type { NimbusEventSourcingDbAdapter, SubscriptionSpec } from '../nimbusAdapter.ts';
import { type OpsVerb, type Part05, v06On } from '../parts.ts';
import { q } from '../quote.ts';
import { needsPersonalStore } from '../storeEmitter.ts';

export const AUDIT_MODEL_PATH = 'src/auditModel.ts';
const SYSTEM_MODEL_PATH = 'src/system/systemModel.ts';

/** Whether the model has a record door or the caller door (R16-28). */
export const usesAudit = (model: Model): boolean =>
    model.aggregates().some((aggregate) => aggregate.audit !== null) || model.auditCallers !== null;

const audited = (model: Model): Aggregate[] => model.aggregates().filter((aggregate) => aggregate.audit !== null);

/** The aggregates whose events the index and the caller door list: every one with a record subject. */
const recorded = (model: Model): Aggregate[] => model.aggregates().filter((aggregate) => !aggregate.free);

const fieldClass = (field: Field): string =>
    field.customFields !== null
        ? 'custom'
        : field.dataClass === 'personal'
        ? 'personal'
        : field.dataClass === 'secret'
        ? 'secret'
        : 'none';

/** Compiles one audit rule over the given roots; `fallback` is the rule of an absent annotation. */
const rule = (text: string | null, fallback: string, scope: FeelScope, params: string[]): string => {
    const { node, errors } = readFeel(text ?? fallback, scope, 'predicate');
    if (node === null) throw new Error(`the audit rule "${text}" does not parse: ${errors.join('; ')}`);
    const code = compileFeel(node, (name) => (Object.hasOwn(scope, name) ? name : undefined));
    const used = code.replace(/'(?:[^'\\]|\\.)*'/g, '');
    const args = params.map((p) => (new RegExp(`\\b${p}\\b`).test(used) ? p : '_' + p));
    return `(${args.join(', ')}) => ${code}`;
};

const OWN_SUBJECT = 'subject = caller.subject';
const SUBJECT_SCOPE: FeelScope = { subject: { is: 'string' }, caller: CALLER };

/** The generated `src/auditModel.ts`: the doors, the event types, how the store is read and the index rows. */
export const auditModelTs = (model: Model, adapter: NimbusEventSourcingDbAdapter): string => {
    const classed = needsPersonalStore(model);
    const esdb = adapter.name() === 'nimbus-eventsourcingdb';
    const doors = audited(model);
    const lines: string[] = [
        '// The audit log of the model (R16-28 to R16-34): its doors, its event types and its index rows; generated.',
        '',
        "import type { Event } from '@nimbus-cqrs/core';",
        classed
            ? "import { load as storedEvents } from './eventstore/raw.ts';"
            : "import { load as storedEvents } from './eventstore/store.ts';",
        `import { ${classed && esdb ? 'outboxOf, ' : ''}type StoreEvent, storeEventToNimbusEvent${
            v06On() && esdb ? ', storedVersion' : ''
        } } from './eventstore/store.ts';`,
        `import { type AuditRow, insertRows${
            esdb && !classed ? ', useOwnDb' : ''
        } } from './eventstore/auditIndex.ts';`,
        "import { type AuditEvent, type AuditModel, dataSubjects, recordId } from './shared/audit.ts';",
        ...(doors.length > 0 ? ["import { subjectEvents } from './write/decide.ts';"] : []),
        "import * as feel from './shared/feel.ts';",
        ...doors.map((aggregate) =>
            `import { fold as fold${studly(aggregate.name)} } from './${
                adapter.writeBase(aggregate).slice('src/'.length)
            }/core/domain/${camel(aggregate.name)}.state.ts';`
        ),
        '',
        ...(esdb && !classed
            ? ['// The app keeps no other PostgreSQL: the index opens its own from PG_URL (R16-3).', 'useOwnDb();', '']
            : []),
        '/** A stored event as the audit reads it; `key` is what its rows of `personal_events` carry (decision 7). */',
        'const audited = (stored: StoreEvent): AuditEvent => {',
        '    const event = storeEventToNimbusEvent(stored) as Event & { caller?: Record<string, unknown> };',
        '    return {',
        '        id: event.id,',
        '        time: event.time,',
        '        type: event.type,',
        '        subject: event.subject,',
        '        data: (event.data ?? {}) as Record<string, unknown>,',
        '        caller: event.caller ?? null,',
        // R17-96: the version the event was stored at.
        ...(v06On() ? [`        version: ${esdb ? 'storedVersion(stored)' : 'stored.version'},`] : []),
        `        key: ${!classed ? 'null' : esdb ? 'outboxOf(stored)' : 'event.id'},`,
        '    };',
        '};',
        '',
        ...(doors.length > 0
            ? [
                '/** The state of a record as a command loads it (personal values joined); null without events. */',
                'const stateOf = async (root: string, id: string, fold: (id: string, events: Event[]) => unknown) => {',
                '    const loaded: Event[] = [];',
                '    for await (const stored of subjectEvents(root, id)) loaded.push(storeEventToNimbusEvent(stored));',
                '    return loaded.length === 0 ? null : fold(id, loaded);',
                '};',
                '',
            ]
            : []),
        'export const AUDIT: AuditModel = {',
        '    records: {',
    ];
    for (const aggregate of doors) {
        const marks = aggregate.audit!;
        const recordScope: FeelScope = { record: objectOf(aggregate.state.fields), caller: CALLER };
        lines.push(
            `        ${q(aggregate.boundedContext + '/' + aggregate.name)}: {`,
            `            context: ${q(aggregate.boundedContext)},`,
            `            aggregate: ${q(aggregate.name)},`,
            `            actors: [${marks.actors.map(q).join(', ')}],`,
            `            state: (id) => stateOf(${q('/' + aggregate.name)}, id, fold${studly(aggregate.name)}),`,
            `            access: ${rule(marks.access, 'true', recordScope, ['record', 'caller'])},`,
            `            personal: ${rule(marks.personal, OWN_SUBJECT, SUBJECT_SCOPE, ['subject', 'caller'])},`,
            '        },',
        );
    }
    lines.push('    },', '    events: {');
    const types: string[] = [];
    for (const aggregate of recorded(model)) {
        for (const event of aggregate.events) {
            types.push(event.type);
            lines.push(
                `        ${q(event.type)}: {`,
                `            name: ${q(event.name)},`,
                `            context: ${q(aggregate.boundedContext)},`,
                `            aggregate: ${q(aggregate.name)},`,
                `            fields: [${
                    event.data.fields.map((f) => `[${q(f.name)}, ${q(fieldClass(f))}]`).join(', ')
                }],`,
                '        },',
            );
        }
    }
    const callers = model.auditCallers;
    lines.push(
        '    },',
        callers === null ? '    callers: null,' : [
            '    callers: {',
            `        actors: [${callers.actors.map(q).join(', ')}],`,
            `        access: ${rule(callers.access, OWN_SUBJECT, SUBJECT_SCOPE, ['subject', 'caller'])},`,
            '    },',
        ].join('\n'),
        '    stored: async (subject) => {',
        '        const events: AuditEvent[] = [];',
        '        for await (const stored of storedEvents(subject)) events.push(audited(stored));',
        '        return events;',
        '    },',
        `    personal: ${classed},`,
        '};',
        '',
        '/** The record of each stored type the index takes. */',
        'const RECORDS: Record<string, { context: string; aggregate: string }> = Object.fromEntries(',
        '    Object.entries(AUDIT.events).map(([type, { context, aggregate }]) => [type, { context, aggregate }]),',
        ');',
        '',
        '/** R16-32: the row of a model event, every column from the event store; null for any other event. */',
        'const auditRow = (stored: StoreEvent): AuditRow | null => {',
        '    const event = audited(stored);',
        '    const record = RECORDS[event.type];',
        '    if (record === undefined) return null;',
        '    const caller = event.caller ?? {};',
        "    const text = (value: unknown) => typeof value === 'string' ? value : null;",
        '    return {',
        '        eventId: event.id,',
        '        position: Number(event.id),',
        '        storeSubject: event.subject,',
        '        ...record,',
        '        recordId: recordId(event.subject),',
        '        type: event.type,',
        '        time: event.time,',
        '        callerSubject: text(caller.subject),',
        '        callerReal: text(caller.realSubject),',
        '        callerTenant: text(caller.tenant),',
        '        dataSubjects: dataSubjects(event.data),',
        '    };',
        '};',
        '',
        '/** The subscription audit-index and the rebuild read the same rows. */',
        'export const AUDIT_INDEX = {',
        `    types: [${[...types].sort().map(q).join(', ')}],`,
        '    row: auditRow,',
        '};',
        '',
        '/** One lane per record, so its first event is indexed first. */',
        'export const auditIndexKey = (stored: StoreEvent): string | null => stored.subject;',
        '',
        'export const auditIndexFeed = async (stored: StoreEvent): Promise<void> => {',
        '    const row = auditRow(stored);',
        '    if (row !== null) await insertRows([row]);',
        '};',
        '',
    );
    return lines.join('\n');
};

/** R16-28: a custom role opens a record door as the door `audit:<aggregate>`, so the role doors list it. */
export const withAuditDoors = (systemModel: string, model: Model): string => {
    const doors = audited(model).map((aggregate) =>
        JSON.stringify({ path: `audit:${aggregate.name}`, actors: aggregate.audit!.actors, grantable: true }, null, 4)
            .split('\n').map((line) => '        ' + line).join('\n')
    );
    const end = '\n    ],\n    roleAdmins:';
    if (doors.length === 0 || !systemModel.includes(end)) return systemModel;
    const listed = /\[\s*$/.test(systemModel.slice(0, systemModel.indexOf(end)));
    return systemModel.replace(end, (listed ? '\n' : ',\n') + doors.join(',\n') + end);
};

const README = `## Audit log

- \`GET /audit/<context>/<aggregate>/<id>\` answers the history of one record from its own stream, newest first:
  who did what and when, with \`page\`, \`pageSize\` (at most 200), \`sort\` (\`-time\` or \`time\`), \`types\`, \`from\`
  and \`to\` (UTC, \`from\` inclusive, \`to\` exclusive). Personal values show only where \`audit-personal\` holds;
  a secret never shows; after \`forget\` a value reads \`{"erased": true}\` and the entry stays.
- \`GET /audit/callers/<subject>\` answers what one person did across records, within the reader's tenant. It reads
  the table \`audit_index\` in PostgreSQL, which the subscription \`audit-index\` fills; it holds ids only.
- \`ops rebuild-audit-index\` fills \`audit_index\` again from the event store (exit 2 when the table does not exist
  yet: start the app once).`;

export const auditPart: Part05 = {
    moduleNames: ['audit'],
    used: usesAudit,
    needsPostgres: usesAudit,
    runtime: (model) => [
        ['audit.ts', 'src/shared/audit.ts'],
        ['auditIndex.ts', 'src/eventstore/auditIndex.ts'],
        ['opsAudit.ts', 'src/eventstore/opsAudit.ts'],
        // Without personal data the index brings the PostgreSQL module itself (R16-3).
        ...(needsPersonalStore(model) ? [] : [['pgDb.ts', 'src/eventstore/db.ts'] as [string, string]]),
    ],
    files: (model, adapter) => [[AUDIT_MODEL_PATH, auditModelTs(model, adapter)]],
    routes: () => ({
        imports: ["import { AUDIT } from './auditModel.ts';", "import { auditRoutes } from './shared/audit.ts';"],
        beforeReady: [],
        afterReady: ['auditRoutes(app, AUDIT);'],
    }),
    bootLines: () => ({
        imports: [
            "import './auditModel.ts';",
            "import { prepareAuditIndex } from './eventstore/auditIndex.ts';",
        ],
        lines: [
            '// R16-3, R16-32: the audit index in PostgreSQL before the subscription writes to it (exit 78 without it).',
            "await atBoot('audit index', prepareAuditIndex);",
        ],
    }),
    subscriptions: (model): SubscriptionSpec[] => [{
        id: 'audit-index',
        kind: 'part',
        item: 'audit-index',
        start: 'beginning',
        subject: '/',
        types: recorded(model).flatMap((aggregate) => aggregate.events.map((event) => event.type)).sort(),
        module: './auditModel.ts',
        key: 'auditIndexKey',
        handle: 'auditIndexFeed',
    }],
    opsVerbs: (): OpsVerb[] => [{
        name: 'rebuild-audit-index',
        usage: 'rebuild-audit-index',
        imports: ["import { opsRebuildAuditIndex } from './eventstore/opsAudit.ts';"],
        run: 'opsRebuildAuditIndex',
    }],
    finish: (model, files) => {
        const system = files.get(SYSTEM_MODEL_PATH);
        return system === undefined ? [] : [[SYSTEM_MODEL_PATH, withAuditDoors(system, model)]];
    },
    readme: () => README,
};
