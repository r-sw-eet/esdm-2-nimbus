// The personal data export of 0019 (R17-121 to R17-129): `GET /personal-data/{subject}` and `/personal-data/me`
// answer one document of everything the app holds about one data subject (what `forget` deletes, plus the events that
// name the person), as JSON or as a ZIP with the files, or as a background job; each export is recorded as an event.

import process from 'node:process';
import { createHash } from 'node:crypto';
import { createEvent, type Event, Exception, getLogger } from '@nimbus-cqrs/core';
import type { Context, Hono } from 'hono';
import { AccessRuleFailed } from './access.ts';
import { type AuditEvent, type AuditModel, recordId, rowsByEvent } from './audit.ts';
import { type Caller, callerMeta } from './caller.ts';
import { clockNow } from './clock.ts';
import { accessDenied, actingAsRefused, Misconfigured } from './errors.ts';
import { type DoorSpec, gate } from './gate.ts';
import { askMain, handleMain } from './mainIsolate.ts';
import {
    eventData,
    type ExportFormat,
    formatOf,
    PERSONAL_EXPORT_MAX_MS,
    PERSONAL_EXPORT_SYNC_MAX_BYTES,
    PERSONAL_EXPORT_SYNC_MAX_ROWS,
    recordSegment,
    sourceOf,
    takeSubjectToken,
} from './personalRules.ts';
import { storedTypes } from './upcast.ts';
import { bytesEntry, crc32, type ZipEntry, zipPieces } from './zip.ts';
import { commands, setupEventStore, type Sql } from '../eventstore/db.ts';
import { type PersonalRow, personalRowsOf } from '../eventstore/auditIndex.ts';
import { createJob, type JobRow, jobView, registerJobDoor } from '../eventstore/jobs.ts';
import { indexToHead } from '../eventstore/opsAudit.ts';

/** The door name of R16-5 and of every refusal (R17-121). */
export const DOOR = 'personal-data';

/** One kept personal file (runtime files.ts). */
export interface PersonalFileMeta {
    id: string;
    tenant: string | null;
    type: string;
    size: number;
    createdAt: string;
}

/** What the generated `src/personalExport.ts` gives the door. */
export interface PersonalExportModel {
    domain: string;
    source: string;
    /** The gate: the actor list of `personal-export`, acting refused. */
    door: DoorSpec;
    /** `personal-export-access` over `subject` and `caller`. */
    rule: (subject: string, caller: Caller) => unknown;
    audit: AuditModel;
    /** Whether the app keeps `personal_events`, `secrets` and `forgotten` (0003). */
    personal: boolean;
    append: (events: Event[]) => Promise<void>;
    files: {
        list: (subject: string) => Promise<PersonalFileMeta[]>;
        bytes: (id: string) => Promise<AsyncIterable<Uint8Array> | null>;
    } | null;
    /** The own sign-in account of the subject; null without own sign-in. */
    account: ((subject: string) => Promise<Account | null>) | null;
    /** The 0020 section; null without notifications. */
    notifications: ((subject: string) => Promise<unknown>) | null;
}

export interface Account {
    name: string;
    tenant: string | null;
    actors: string[];
    createdAt: string;
    confirmedAt: string | null;
}

// ---- refusals --------------------------------------------------------------------------------------------------

/** 406 NOT_ACCEPTABLE (R17-122). */
export const notAcceptable = (): Exception =>
    new Exception('NOT_ACCEPTABLE', 'The personal data export answers application/json or application/zip', {
        errorCode: 'NOT_ACCEPTABLE',
    }, 406);

const rateLimited = (retryAfter: number): Exception =>
    new Exception('TOO_MANY_REQUESTS', `${DOOR}: too many requests, retry in ${retryAfter} s`, {
        errorCode: 'RATE_LIMITED',
        door: DOOR,
        retryAfter,
    }, 429);

/** A rule that gives no boolean is an error of the rule: a 500, logged, never a pass (R15-14). */
const ruleHolds = (rule: () => unknown): boolean => {
    let answer: unknown;
    try {
        answer = rule();
    } catch (error) {
        throw failed(error instanceof Error ? error.message : String(error));
    }
    if (typeof answer === 'boolean') return answer;
    throw failed(`it gives ${answer === undefined ? 'null' : JSON.stringify(answer)}`);
};

const failed = (reason: string): AccessRuleFailed => {
    const error = new AccessRuleFailed(DOOR, reason);
    getLogger().error({ category: 'Access', message: error.message });
    return error;
};

handleMain('personal-data-rate', (body) => takeSubjectToken((body as { key: string }).key, clockNow()));

// ---- reads -----------------------------------------------------------------------------------------------------

/** On EventSourcingDB without personal data no store module opens PostgreSQL: the export opens it from PG_URL. */
const opened = (): void => {
    try {
        commands();
        return;
    } catch {
        // not set up in this process yet
    }
    const url = process.env.PG_URL;
    if (url === undefined || url === '') throw new Misconfigured('PG_URL must be set: the export reads PostgreSQL');
    if (!URL.canParse(url)) throw new Misconfigured('PG_URL is no URL');
    setupEventStore(url, 2);
};

const db = <T>(query: (sql: Sql) => PromiseLike<T>): Promise<T> => {
    opened();
    return commands().call(query, 10_000);
};

const iso = (value: unknown): string => new Date(value as string).toISOString();

/** One row of `audit_index` that names the subject (R17-126). */
interface Named {
    eventId: string;
    storeSubject: string;
    context: string;
    aggregate: string;
    recordId: string;
    recordTenant: string | null;
}

const namedEvents = (subject: string): Promise<Named[]> =>
    db((sql) =>
        sql`SELECT event_id, store_subject, context, aggregate, record_id, record_tenant FROM audit_index
            WHERE ${subject} = ANY(data_subjects) OR record_id = ${subject} OR caller_subject = ${subject}
                OR caller_real = ${subject}
            ORDER BY position`
    ).then((rows) =>
        rows.map((row) => ({
            eventId: String(row.event_id),
            storeSubject: String(row.store_subject),
            context: String(row.context),
            aggregate: String(row.aggregate),
            recordId: String(row.record_id),
            recordTenant: row.record_tenant === null ? null : String(row.record_tenant),
        }))
    );

/** A row of the subject's chain or of a custom field chain of the subject's record. */
interface ChainRow {
    subject: string;
    type: string;
    time: string;
    key: string | null;
    data: Record<string, unknown>;
}

const chainRows = (subject: string): Promise<ChainRow[]> =>
    db((sql) =>
        sql`SELECT subject, type, time, event_id, data FROM personal_events
            WHERE subject = ${subject} OR left(subject, ${subject.length + 1}) = ${subject + '/'}
            ORDER BY position`
    ).then((rows) =>
        rows.map((row) => ({
            subject: String(row.subject),
            type: String(row.type),
            time: iso(row.time),
            key: row.event_id === null ? null : String(row.event_id),
            data: (row.data ?? {}) as Record<string, unknown>,
        }))
    );

/** The rows of the synchronous limit: the chain rows and the index rows of the subject (R17-129). */
const rowCount = (subject: string, personal: boolean): Promise<number> =>
    db((sql) =>
        sql`SELECT (SELECT count(*) FROM audit_index WHERE ${subject} = ANY(data_subjects) OR record_id = ${subject}
                OR caller_subject = ${subject} OR caller_real = ${subject})
            + ${
            personal
                ? sql`(SELECT count(*) FROM personal_events WHERE subject = ${subject}
                    OR left(subject, ${subject.length + 1}) = ${subject + '/'})`
                : sql`0`
        } AS n`
    ).then((rows) => Number(rows[0]?.n ?? 0));

const forgottenAt = async (subject: string): Promise<string | null> => {
    const rows = await db((sql) => sql`SELECT at FROM forgotten WHERE subject = ${subject}`);
    return rows.length === 0 ? null : iso(rows[0].at);
};

const secretRows = (subject: string) =>
    db((sql) =>
        sql`SELECT key, kind, changed_at FROM secrets WHERE strpos(key, ${'/' + subject + '/'}) > 0 ORDER BY key`
    ).then((rows) =>
        rows.map((row) => ({ key: String(row.key), kind: String(row.kind), changedAt: iso(row.changed_at) }))
            .filter(({ key }) => key.slice(key.indexOf('/') + 1, key.lastIndexOf('/')) === subject)
    );

// ---- the document (R17-123 to R17-128) -------------------------------------------------------------------------

/** Who reads: their own document holds every tenant, anyone else's only `tenant` (R17-128). */
export interface Scope {
    own: boolean;
    tenant: string | null;
}

const inScope = (scope: Scope, tenant: string | null | undefined): boolean =>
    scope.own || (scope.tenant !== null && tenant !== undefined && tenant === scope.tenant);

/** The sections of the document in their order (R17-123). */
export interface PersonalDocument {
    subject: string;
    exportedAt: string;
    forgotten: boolean;
    forgottenAt?: string;
    values: unknown[];
    secrets: unknown[];
    customFields: unknown[];
    files: unknown[];
    account: unknown;
    notifications: unknown;
    events: unknown[];
    exports: unknown[];
    complete?: true;
}

/** A built document, its bytes, and the file entries of a ZIP. */
export interface Built {
    document: PersonalDocument;
    text: string;
    sha256: string;
    zipFiles: ZipEntry[];
    fileBytes: number;
}

const exportRecord = (subject: string): string => `/personal-export/${recordSegment(subject)}`;

const exportedType = (model: PersonalExportModel): string => `${model.domain}.privacy.personal-data-exported`;

/**
 * Builds the document of `subject` for a reader (R17-123 to R17-128); `deadline` cuts it (R17-129). `reached` is the
 * position an earlier pass brought the index to.
 */
export const buildDocument = async (
    model: PersonalExportModel,
    subject: string,
    scope: Scope,
    at: number,
    deadline: number | null,
    reached: number | null = null,
): Promise<Built> => {
    const late = () => deadline !== null && Date.now() > deadline;
    let cut = false;
    const forgotten = model.personal ? await forgottenAt(subject) : null;
    // Read before the index reaches the head, so the event of each of these values is below that head.
    const chain = model.personal && forgotten === null ? await chainRows(subject) : [];
    let { whole } = await indexToHead(reached, deadline);
    const named = await namedEvents(subject);
    const tenantOf = new Map(named.map((n) => [n.eventId, n.recordTenant]));
    const recordTenant = (aggregate: string, id: string): string | null | undefined =>
        named.find((n) => n.aggregate === aggregate && n.recordId === id)?.recordTenant;
    // The events of the index, read from their streams, with the rows each wrote.
    const streams = new Map<string, AuditEvent[]>();
    for (const storeSubject of new Set(named.map((n) => n.storeSubject))) {
        streams.set(storeSubject, await model.audit.stored(storeSubject));
    }
    const byId = new Map<string, AuditEvent>();
    for (const stream of streams.values()) for (const event of stream) byId.set(event.id, event);
    const keys = [...byId.values()].map((e) => e.key).filter((k): k is string => k !== null);
    const rows = model.personal ? await personalRowsOf(keys) : [];
    const written = new Map<string, PersonalRow[]>();
    for (const stream of streams.values()) for (const [id, mine] of rowsByEvent(stream, rows)) written.set(id, mine);
    const byKey = new Map<string, AuditEvent>();
    for (const event of byId.values()) if (event.key !== null) byKey.set(event.key, event);

    const values: unknown[] = [];
    const customFields: { record: string; field: string; values: unknown[] }[] = [];
    const secrets: unknown[] = [];
    const files: unknown[] = [];
    const zipFiles: ZipEntry[] = [];
    let fileBytes = 0;
    let account: unknown = null;
    if (forgotten === null) {
        // values and customFields (R17-124)
        const indexedTypes = new Set(storedTypes(Object.keys(model.audit.events)));
        for (const row of chain) {
            const event = row.key === null ? undefined : byKey.get(row.key);
            // Its write is not finished, or the index lacks its event (a rebuild runs): the tenant or writer is unknown.
            const indexed = event !== undefined && tenantOf.has(event.id);
            if (!indexed && row.key !== null && indexedTypes.has(row.type)) whole = false;
            if (!inScope(scope, event === undefined ? undefined : tenantOf.get(event.id))) continue;
            const typeName = model.audit.events[row.type]?.name ?? row.type.slice(row.type.lastIndexOf('.') + 1);
            const time = event?.time ?? row.time;
            if (row.subject === subject) {
                for (const [field, value] of Object.entries(row.data)) {
                    values.push({
                        field: `${typeName}.${field}`,
                        value,
                        time,
                        event: event?.id ?? null,
                        source: sourceOf(event?.caller ?? null, subject),
                    });
                }
            } else {
                const field = row.subject.slice(subject.length + 1);
                let entry = customFields.find((c) => c.field === field);
                if (entry === undefined) customFields.push(entry = { record: subject, field, values: [] });
                entry.values.push({ value: row.data.value, time, event: event?.id ?? null });
            }
        }
        cut ||= late();
        // secrets (R17-123): never a value or a hash
        if (!cut && model.personal) {
            for (const row of await secretRows(subject)) {
                if (!inScope(scope, recordTenant(row.key.slice(0, row.key.indexOf('/')), subject))) continue;
                secrets.push({ key: row.key, kind: row.kind, exists: true, changedAt: row.changedAt });
            }
        }
        // files (R17-125): the field and record of the value that names the file
        if (!cut && model.files !== null) {
            for (const file of await model.files.list(subject)) {
                const row = chain.find((r) => r.subject === subject && Object.values(r.data).includes(file.id));
                const event = row?.key == null ? undefined : byKey.get(row.key);
                const tenant = event === undefined ? file.tenant : tenantOf.get(event.id);
                if (!inScope(scope, tenant)) continue;
                const bytes = await model.files.bytes(file.id);
                if (bytes === null) continue;
                const hash = createHash('sha256');
                let crc = 0;
                let size = 0;
                for await (const piece of bytes) {
                    hash.update(piece);
                    crc = crc32(piece, crc);
                    size += piece.byteLength;
                }
                files.push({
                    id: file.id,
                    field: row === undefined ? null : Object.entries(row.data).find(([, v]) => v === file.id)![0],
                    record: event === undefined ? null : recordId(event.subject),
                    kind: file.type,
                    size,
                    sha256: hash.digest('hex'),
                    createdAt: file.createdAt,
                });
                fileBytes += size;
                zipFiles.push({
                    name: `files/${file.id}`,
                    size,
                    crc,
                    bytes: async function* () {
                        const again = await model.files!.bytes(file.id);
                        if (again !== null) yield* again;
                    },
                });
            }
        }
        if (!cut && model.account !== null) {
            const found = await model.account(subject);
            account = found !== null && inScope(scope, found.tenant) ? found : null;
        }
        cut ||= late();
    }
    const notifications = forgotten === null && !cut && model.notifications !== null
        ? await model.notifications(subject)
        : null;
    // events (R17-126), in store order
    const events: unknown[] = [];
    if (!cut) {
        for (const n of named) {
            const event = byId.get(n.eventId);
            const type = event === undefined ? undefined : model.audit.events[event.type];
            if (event === undefined || type === undefined || !inScope(scope, n.recordTenant)) continue;
            events.push({
                id: event.id,
                type: type.name,
                version: (event as { version?: number }).version ?? 1,
                time: event.time,
                record: { context: n.context, aggregate: n.aggregate, id: n.recordId },
                caller: event.caller ?? {},
                data: eventData(event, type, written.get(event.id) ?? [], subject),
            });
        }
        cut ||= late();
    }
    // exports (R17-127): the earlier records of this subject
    const exports = (await model.audit.stored(exportRecord(subject)))
        .filter((event) => event.type === exportedType(model))
        .map((event) => ({ time: event.time, format: event.data.format, caller: event.caller ?? {} }));
    const document: PersonalDocument = {
        subject,
        exportedAt: new Date(at).toISOString(),
        forgotten: forgotten !== null,
        ...(forgotten === null ? {} : { forgottenAt: forgotten }),
        values,
        secrets,
        customFields,
        files,
        account,
        notifications,
        events,
        exports,
        ...(cut || !whole ? {} : { complete: true as const }),
    };
    const text = JSON.stringify(document);
    return {
        document,
        text,
        sha256: createHash('sha256').update(text).digest('hex'),
        zipFiles,
        fileBytes,
    };
};

/** R17-127: `personal-data-exported` with ids, the format, the counts and the hash; written before the first byte. */
export const recordExport = async (
    model: PersonalExportModel,
    built: Built,
    format: ExportFormat,
    caller: Caller,
): Promise<void> => {
    const d = built.document;
    await model.append([{
        ...createEvent<Event>({
            type: exportedType(model),
            source: model.source,
            correlationid: crypto.randomUUID(),
            subject: exportRecord(d.subject),
            data: {
                subject: d.subject,
                format,
                counts: {
                    values: d.values.length,
                    secrets: d.secrets.length,
                    customFields: d.customFields.length,
                    files: d.files.length,
                    events: d.events.length,
                    exports: d.exports.length,
                },
                sha256: built.sha256,
            },
        }),
        caller: callerMeta(caller),
    } as never]);
};

const encoder = new TextEncoder();

/** The bytes of an export: the document, or the ZIP of the document and the files (R17-125). */
export const exportPieces = (built: Built, format: ExportFormat, at: number): AsyncIterable<Uint8Array> =>
    format === 'json'
        ? (async function* () {
            yield encoder.encode(built.text);
        })()
        : zipPieces([bytesEntry('personal-data.json', encoder.encode(built.text)), ...built.zipFiles], at);

/** The headers of an answer, the same for the stream and the file of a job (R17-122, R17-110). */
export const exportHeaders = (subject: string, format: ExportFormat, at: number): Record<string, string> => ({
    'Content-Type': format === 'json' ? 'application/json' : 'application/zip',
    'Content-Disposition': `attachment; filename="personal-data-${encodeURIComponent(subject)}-${
        new Date(at).toISOString().slice(0, 10)
    }.${format}"`,
    'Cache-Control': 'private, no-store',
});

// ---- the door (R17-121, R17-122, R17-129) ---------------------------------------------------------------------

/** What a job keeps of its request: the subject, the format and the caller as the door saw it. */
interface StoredRequest {
    subject: string;
    format: ExportFormat;
    scope: Scope;
    caller: Pick<Caller, 'subject' | 'tenant' | 'actors' | 'roles' | 'realSubject' | 'confirmed'>;
}

/** Every refusal of the actor list answers ACCESS_DENIED, so the door never tells why (as the audit doors). */
const gated = async (c: Context, door: DoorSpec): Promise<Caller> => {
    try {
        return await gate(c, door);
    } catch (error) {
        const code = (error as { details?: { errorCode?: unknown } }).details?.errorCode;
        if (code === 'FORBIDDEN') throw accessDenied(DOOR);
        if (code === 'ACTING_SESSION_CLOSED') throw actingAsRefused(DOOR);
        throw error;
    }
};

const asksAsync = (c: Context): boolean => /(^|[\s,;])respond-async($|[\s,;=])/i.test(c.req.header('Prefer') ?? '');

/** GET /personal-data/{subject} and /personal-data/me. */
export const personalDataAnswer = async (c: Context, model: PersonalExportModel, me: boolean): Promise<Response> => {
    const caller = await gated(c, model.door);
    const subject = me ? caller.subject! : c.req.param('subject') ?? '';
    if (!ruleHolds(() => model.rule(subject, caller))) throw accessDenied(DOOR);
    const format = formatOf(c.req.header('Accept') ?? null);
    if (format === null) throw notAcceptable();
    const retryAfter = await askMain<number>('personal-data-rate', {
        key: `${DOOR}|subject|${subject}|${caller.subject}`,
    });
    if (retryAfter > 0) {
        c.header('Retry-After', String(retryAfter));
        throw rateLimited(retryAfter);
    }
    const scope: Scope = { own: subject === caller.subject, tenant: caller.tenant };
    const deadline = Date.now() + PERSONAL_EXPORT_MAX_MS;
    const { reached } = await indexToHead(null, deadline);
    const total = await rowCount(subject, model.personal);
    const files = format === 'zip' && model.files !== null
        ? (await model.files.list(subject)).reduce((sum, f) => sum + f.size, 0)
        : 0;
    const asked = asksAsync(c);
    if (asked || total > PERSONAL_EXPORT_SYNC_MAX_ROWS || files > PERSONAL_EXPORT_SYNC_MAX_BYTES) {
        const request: StoredRequest = {
            subject,
            format,
            scope,
            caller: {
                subject: caller.subject,
                tenant: caller.tenant,
                actors: [...caller.actors],
                roles: [...caller.roles],
                realSubject: caller.realSubject,
                confirmed: caller.confirmed,
            },
        };
        const job = await createJob({
            kind: 'personal',
            door: DOOR,
            format,
            locale: null,
            request,
            owner: caller,
            subject,
            total,
        });
        return c.json(jobView(job, false), 202, {
            Location: `/exports/${job.id}`,
            ...(asked ? { 'Preference-Applied': 'respond-async' } : {}),
            'Cache-Control': 'private, no-store',
        });
    }
    const at = clockNow();
    const built = await buildDocument(model, subject, scope, at, deadline, reached);
    await recordExport(model, built, format, caller);
    logExport(subject, caller.subject, format, null);
    const pieces = exportPieces(built, format, at)[Symbol.asyncIterator]();
    return new Response(
        new ReadableStream<Uint8Array>({
            async pull(controller) {
                try {
                    const next = await pieces.next();
                    if (next.done) controller.close();
                    else controller.enqueue(next.value);
                } catch (error) {
                    controller.error(error);
                }
            },
        }),
        { status: 200, headers: exportHeaders(subject, format, at) },
    );
};

/** One log line per export: the subject and caller ids and the format, never a value. */
const logExport = (subject: string, caller: string | null, format: string, job: string | null) =>
    getLogger().info({
        category: 'Exports',
        message: `personal data of ${subject} exported by ${caller ?? 'anonymous'} as ${format}${
            job === null ? '' : ` (${job})`
        }`,
    });

/** The job door of the export: the same document for the stored request, recorded before the job is ready. */
const personalJobDoor = (model: PersonalExportModel) => ({
    spec: model.door,
    headers: (job: JobRow) => exportHeaders(job.subject ?? '', job.format as ExportFormat, Date.parse(job.createdAt)),
    file: async (job: JobRow, stored: unknown) => {
        const request = stored as StoredRequest;
        const at = Date.parse(job.createdAt);
        const built = await buildDocument(model, request.subject, request.scope, clockNow(), null);
        const caller = { ...request.caller, system: null } as Caller;
        return {
            total: job.total,
            pieces: (async function* () {
                yield* exportPieces(built, request.format, at);
                // Written once the file is whole, before the job turns ready (R17-127).
                await recordExport(model, built, request.format, caller);
                logExport(request.subject, caller.subject, request.format, job.id);
            })(),
        };
    },
});

/** Registers the job door, in the api and in the worker. */
export const registerPersonalExport = (model: PersonalExportModel): void =>
    registerJobDoor(DOOR, personalJobDoor(model));

/** Mounts the two doors in `src/http.ts`; `me` first, so it is never read as a subject id. */
export const personalExportRoutes = (app: Hono, model: PersonalExportModel): void => {
    app.get('/personal-data/me', (c) => personalDataAnswer(c, model, true));
    app.get('/personal-data/:subject', (c) => personalDataAnswer(c, model, false));
};
