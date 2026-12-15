// Links between host platforms and the app (0011 host platforms amendment, R17-146 to R17-153): the six link doors
// of the `access` context, the single-use codes in PostgreSQL, and the read models `host-tenants` and `host-accounts`
// the gate asks for a host caller's tenant and subject.

import { Exception, getLogger } from '@nimbus-cqrs/core';
import { getCorrelationId } from '@nimbus-cqrs/hono';
import { getMongoConnectionManager } from '@nimbus-cqrs/mongodb';
import { getEnv } from '@nimbus-cqrs/utils';
import { ulid } from '@std/ulid';
import type { Context, Hono } from 'hono';
import process from 'node:process';
import {
    appends,
    commands,
    read,
    SCHEMA_LOCK,
    SCHEMA_LOCK_TIMEOUT_MS,
    setupEventStore,
    type Sql,
    WRITE_DEADLINE_MS,
} from '../eventstore/db.ts';
import { HOST_ADMIN } from '../hostRules.ts';
import type { Caller, HostCaller } from '../shared/caller.ts';
import { clockNow } from '../shared/clock.ts';
import { doorMarks } from '../shared/doorChecks.ts';
import { accessDenied, Misconfigured, tokenInvalid, tokenMissing } from '../shared/errors.ts';
import { bearer, gate } from '../shared/gate.ts';
import { type HostLinks, hostNames, hostsHealth, setHostLinks } from '../shared/hostTokens.ts';
import { decodeJwt } from '../shared/token.ts';
import { commandBody } from '../write/body.ts';
import { BodyCheck, decideAndWrite, findRows, readRow, type SystemContext } from './systemCore.ts';
import { codeHash, codeOf, HOST_LINK_CODE_MS, readCode, shownCode } from './linkCodes.ts';
import { SYSTEM } from './systemModel.ts';

const newCode = (): string => {
    for (;;) {
        const code = codeOf(crypto.getRandomValues(new Uint8Array(32)));
        if (code !== null) return code;
    }
};

// ---- PostgreSQL ---------------------------------------------------------------------------

/** R17-154: on EventSourcingDB without other PostgreSQL tables the codes open it from PG_URL. */
const opened = (): void => {
    try {
        commands();
        return;
    } catch {
        // not set up in this process yet
    }
    const url = process.env.PG_URL;
    if (url === undefined || url === '') throw new Misconfigured('PG_URL must be set: host_link_codes lives in it');
    if (!URL.canParse(url)) throw new Misconfigured('PG_URL is no URL');
    setupEventStore(url, 2);
};

const reading = <T>(query: (sql: Sql) => PromiseLike<T>): Promise<T> => {
    opened();
    return read(query);
};

const writing = <T>(query: (sql: Sql) => PromiseLike<T>): Promise<T> => {
    opened();
    return appends().call(query, WRITE_DEADLINE_MS);
};

const CODES_TABLE = `CREATE TABLE IF NOT EXISTS host_link_codes (
    code_hash TEXT PRIMARY KEY,
    link_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    host TEXT NOT NULL,
    tenant TEXT,
    subject TEXT,
    expires_at TIMESTAMPTZ NOT NULL
)`;

let tableMade: Promise<void> | null = null;

const sweep = (): Promise<unknown> =>
    writing((sql) => sql`DELETE FROM host_link_codes WHERE expires_at <= to_timestamp(${clockNow() / 1000})`);

/** Makes `host_link_codes` when it is missing and deletes the expired codes (at boot and on each start). */
export const prepareHostLinks = async (): Promise<void> => {
    tableMade ??= (async () => {
        const [row] = await reading((sql) => sql`SELECT to_regclass('host_link_codes') IS NOT NULL AS present`);
        if (row.present === true) return;
        await writing((sql) =>
            sql.unsafe([
                `SELECT set_config('lock_timeout', '${SCHEMA_LOCK_TIMEOUT_MS}', true)`,
                `SELECT pg_advisory_xact_lock(${SCHEMA_LOCK})`,
                CODES_TABLE,
            ].join(';\n'))
        );
    })().catch((error) => {
        tableMade = null;
        throw error;
    });
    await tableMade;
    await sweep();
};

type CodeRow = { hash: string; linkId: string; tenant: string | null; subject: string | null };

/** The good code of this kind and host; a code that is unknown, expired, of the other kind or used is the 401. */
const codeRow = async (typed: string, kind: 'tenant' | 'account', host: string): Promise<CodeRow> => {
    const code = readCode(typed);
    if (code === null) throw refused('the link code has no code form');
    await prepareHostLinks();
    const hash = await codeHash(code);
    const [row] = await reading((sql) =>
        sql`SELECT link_id, tenant, subject FROM host_link_codes
            WHERE code_hash = ${hash} AND kind = ${kind} AND host = ${host}
                AND expires_at > to_timestamp(${clockNow() / 1000})`
    );
    if (row === undefined) throw refused('the link code is unknown, expired or used');
    return { hash, linkId: String(row.link_id), tenant: row.tenant ?? null, subject: row.subject ?? null };
};

/** Takes the code in the statement that deletes it: of two completions at once exactly one passes. */
const takeCode = async (hash: string): Promise<void> => {
    const rows = await writing((sql) =>
        sql`DELETE FROM host_link_codes
            WHERE code_hash = ${hash} AND expires_at > to_timestamp(${clockNow() / 1000}) RETURNING 1`
    );
    if (rows.length !== 1) throw refused('the link code was used meanwhile');
};

const refused = (reason: string): Exception => {
    // The reason for the log; the code itself never appears in a log line.
    getLogger().info({ category: 'Auth', message: `link code refused: ${reason}` });
    return tokenInvalid();
};

// ---- the read models (R17-151) ------------------------------------------------------------

type TenantLink = { host: string; organisation: string; tenant: string; linkedAt: string };
type AccountLink = { host: string; user: string; subject: string; tenant: string | null; linkedAt: string };
type Linked<L> = { link: L | null };

const text = (value: unknown): string | null => value === null || value === undefined ? null : String(value);

export const HOST_TENANTS: SystemContext<Linked<TenantLink>> = {
    name: 'host-tenants',
    collection: 'host_tenants',
    events: ['host-tenant-linked', 'host-tenant-unlinked'],
    initial: () => ({ link: null }),
    evolve: (state, name, data, time) =>
        name === 'host-tenant-linked'
            ? {
                link: {
                    host: String(data['host']),
                    organisation: String(data['organisation']),
                    tenant: String(data['tenant']),
                    linkedAt: time,
                },
            }
            : name === 'host-tenant-unlinked'
            ? { link: null }
            : state,
};

export const HOST_ACCOUNTS: SystemContext<Linked<AccountLink>> = {
    name: 'host-accounts',
    collection: 'host_accounts',
    events: ['host-account-linked', 'host-account-unlinked'],
    initial: () => ({ link: null }),
    evolve: (state, name, data, time) =>
        name === 'host-account-linked'
            ? {
                link: {
                    host: String(data['host']),
                    user: String(data['user']),
                    subject: String(data['subject']),
                    tenant: text(data['tenant']),
                    linkedAt: time,
                },
            }
            : name === 'host-account-unlinked'
            ? { link: null }
            : state,
};

/** The starts of links, one subject per minted link id; no read model asks them. */
export const HOST_STARTS: SystemContext<Record<string, never>> = {
    name: 'host-links',
    collection: 'host_link_starts',
    events: ['host-link-started'],
    initial: () => ({}),
    evolve: (state) => state,
};

const tenantKey = (host: string, organisation: string): string => `${host}:${organisation}`;
const accountKey = (host: string, user: string): string => `${host}:${user}`;

/** What the gate asks for a host caller (R17-144). */
export const HOST_LINKS: HostLinks = {
    tenantOf: async (host, organisation) =>
        (await readRow(HOST_TENANTS, tenantKey(host, organisation)))?.link?.tenant ?? null,
    subjectOf: async (host, user) => (await readRow(HOST_ACCOUNTS, accountKey(host, user)))?.link?.subject ?? null,
};

/** Every isolate that serves doors: the gate reads the links. */
export const useHostLinks = (): void => setHostLinks(HOST_LINKS);

/** R17-153: a forgotten subject's account links go after the forget write; tenant links hold no person and stay. */
export const forgetHostAccounts = async (subject: string): Promise<void> => {
    const env = getEnv({ variables: ['MONGO_DB'] });
    const db = await getMongoConnectionManager().getDatabase(env.MONGO_DB);
    await db.collection(HOST_ACCOUNTS.collection).deleteMany({ 'state.link.subject': subject });
};

/** R17-155: the two read models and the health of each host, for `/_dev/host-links`. */
export const hostLinkRows = async (): Promise<Record<string, unknown>> => ({
    hosts: hostsHealth(),
    tenants: (await findRows(HOST_TENANTS, { 'state.link': { $ne: null } })).map((row) => row.state.link),
    accounts: (await findRows(HOST_ACCOUNTS, { 'state.link': { $ne: null } })).map((row) => row.state.link),
});

// ---- the doors (R17-146 to R17-151) -------------------------------------------------------

type Body = Record<string, unknown>;

interface LinkDoor {
    readonly name: string;
    /** Null: any caller passes the gate, and the door checks its token itself. */
    readonly actors: readonly string[] | null;
    readonly run: (c: Context, body: Body, caller: Caller, correlationId: string) => Promise<Record<string, unknown>>;
}

/** HOST_TENANT_LINKED: a host organisation links to one app tenant. */
const tenantLinked = (host: string, organisation: string): Exception =>
    new Exception(
        'CONFLICT',
        'The host organisation is linked to a tenant already',
        { errorCode: 'HOST_TENANT_LINKED', host, organisation },
        409,
    );

/** `host`: a host of auth.yaml (400 `enum` otherwise). */
const hostField = (check: BodyCheck): string | undefined => {
    const host = check.text('host');
    if (host !== undefined && !hostNames().includes(host)) {
        check.issues.push({ path: ['data', 'host'], rule: 'enum' });
        return undefined;
    }
    return host;
};

const signedIn = (caller: Caller): void => {
    if (caller.subject === null) throw tokenMissing();
};

/** A start or an unlink needs a token of the app's own source (R17-151). */
const ownSource = (door: string, caller: Caller): void => {
    signedIn(caller);
    if (caller.host !== undefined) throw accessDenied(door);
};

/** A complete door needs a host token. */
const hostSource = (door: string, caller: Caller): HostCaller => {
    signedIn(caller);
    if (caller.host === undefined) throw accessDenied(door);
    return caller.host;
};

/** R17-148: the host's `admin` rule over the verified claims; false or a FEEL error is no admin. */
const adminHolds = (c: Context, host: string): boolean => {
    const token = bearer(c);
    if (token === null) return false;
    try {
        return HOST_ADMIN[host]?.(decodeJwt(token).payload) === true;
    } catch (error) {
        getLogger().warn({
            category: 'Auth',
            message: `host ${host}: the admin rule gave no answer`,
            error: error as Error,
        });
        return false;
    }
};

const isRoleAdmin = (caller: Caller): boolean => caller.actors.some((actor) => SYSTEM.roleAdmins.includes(actor));

/** Records a start (event, then the hashed code) and answers the code once. */
const started = async (
    kind: 'tenant' | 'account',
    host: string,
    caller: Caller,
    correlationId: string,
): Promise<Record<string, unknown>> => {
    await prepareHostLinks();
    const linkId = ulid();
    const code = newCode();
    const expires = clockNow() + HOST_LINK_CODE_MS;
    const subject = kind === 'account' ? caller.subject : null;
    await decideAndWrite(
        HOST_STARTS,
        linkId,
        `start-${kind === 'tenant' ? 'host' : 'account'}-link`,
        caller,
        correlationId,
        () => ({
            events: [{
                name: 'host-link-started',
                data: { linkId, kind, host, tenant: caller.tenant, subject, expires: new Date(expires).toISOString() },
            }],
            result: null,
        }),
    );
    const hash = await codeHash(code);
    await writing((sql) =>
        sql`INSERT INTO host_link_codes (code_hash, link_id, kind, host, tenant, subject, expires_at)
            VALUES (${hash}, ${linkId}, ${kind}, ${host}, ${caller.tenant}, ${subject}, to_timestamp(${
            expires / 1000
        }))`
    );
    return { id: linkId, code: shownCode(code), expiresAt: new Date(expires).toISOString() };
};

export const HOST_LINK_DOORS: readonly LinkDoor[] = [
    {
        name: 'start-host-link',
        actors: SYSTEM.roleAdmins,
        run: (_c, body, caller, correlationId) => {
            const check = new BodyCheck(body);
            const host = hostField(check);
            check.done();
            ownSource('start-host-link', caller);
            if (caller.tenant === null) throw accessDenied('start-host-link');
            return started('tenant', host!, caller, correlationId);
        },
    },
    {
        name: 'start-account-link',
        actors: null,
        run: (_c, body, caller, correlationId) => {
            const check = new BodyCheck(body);
            const host = hostField(check);
            check.done();
            ownSource('start-account-link', caller);
            return started('account', host!, caller, correlationId);
        },
    },
    {
        name: 'complete-host-link',
        actors: null,
        run: async (c, body, caller, correlationId) => {
            const check = new BodyCheck(body);
            const typed = check.text('code', true, 64);
            check.done();
            const host = hostSource('complete-host-link', caller);
            // Before the code is read, so a refused admin leaves it good.
            if (!adminHolds(c, host.name) || host.organisation === null) throw accessDenied('complete-host-link');
            const organisation = host.organisation;
            const found = await codeRow(typed!, 'tenant', host.name);
            const key = tenantKey(host.name, organisation);
            if ((await readRow(HOST_TENANTS, key))?.link != null) throw tenantLinked(host.name, organisation);
            await takeCode(found.hash);
            await decideAndWrite(HOST_TENANTS, key, 'complete-host-link', caller, correlationId, (state) => {
                if (state.link !== null) throw tenantLinked(host.name, organisation);
                return {
                    events: [{
                        name: 'host-tenant-linked',
                        data: { host: host.name, organisation, tenant: found.tenant },
                    }],
                    result: null,
                };
            });
            return { id: key, tenant: found.tenant };
        },
    },
    {
        name: 'complete-account-link',
        actors: null,
        run: async (_c, body, caller, correlationId) => {
            const check = new BodyCheck(body);
            const typed = check.text('code', true, 64);
            check.done();
            const host = hostSource('complete-account-link', caller);
            const found = await codeRow(typed!, 'account', host.name);
            // Two accounts of one customer only: the organisation's tenant is the tenant of the start.
            if (caller.tenant !== found.tenant) throw accessDenied('complete-account-link');
            await takeCode(found.hash);
            const key = accountKey(host.name, host.user);
            await decideAndWrite(HOST_ACCOUNTS, key, 'complete-account-link', caller, correlationId, () => ({
                events: [{
                    name: 'host-account-linked',
                    data: { host: host.name, user: host.user, subject: found.subject, tenant: found.tenant },
                }],
                result: null,
            }));
            return { id: key, subject: found.subject };
        },
    },
    {
        name: 'unlink-host-tenant',
        actors: SYSTEM.roleAdmins,
        run: async (_c, body, caller, correlationId) => {
            const check = new BodyCheck(body);
            const host = hostField(check);
            const organisation = check.text('organisation', true, 128);
            check.done();
            ownSource('unlink-host-tenant', caller);
            const key = tenantKey(host!, organisation!);
            await decideAndWrite(HOST_TENANTS, key, 'unlink-host-tenant', caller, correlationId, (state) => {
                if (state.link === null || caller.tenant === null || state.link.tenant !== caller.tenant) {
                    throw accessDenied('unlink-host-tenant');
                }
                return { events: [{ name: 'host-tenant-unlinked', data: { host, organisation } }], result: null };
            });
            return { id: key };
        },
    },
    {
        name: 'unlink-host-account',
        actors: null,
        run: async (_c, body, caller, correlationId) => {
            const check = new BodyCheck(body);
            const host = hostField(check);
            const user = check.text('user', true, 128);
            check.done();
            ownSource('unlink-host-account', caller);
            const key = accountKey(host!, user!);
            await decideAndWrite(HOST_ACCOUNTS, key, 'unlink-host-account', caller, correlationId, (state) => {
                const link = state.link;
                const own = link !== null && link.subject === caller.subject;
                const admin = link !== null && isRoleAdmin(caller) && caller.tenant !== null &&
                    link.tenant === caller.tenant;
                if (!own && !admin) throw accessDenied('unlink-host-account');
                return { events: [{ name: 'host-account-unlinked', data: { host, user } }], result: null };
            });
            return { id: key };
        },
    },
];

/**
 * The routes `/access/<door>`: the body, the gate of R15-1 (every link door refuses an acting token, R17-151), the
 * door, and an answer for this caller only.
 */
export const mountHostLinks = (web: Hono): void => {
    for (const door of HOST_LINK_DOORS) {
        const path = `access/${door.name}`;
        const spec = {
            name: door.name,
            path,
            actors: door.actors,
            refusesActingAs: true,
            needsConfirmed: false,
            ...doorMarks(path),
        };
        web.post(`/${path}`, async (c) => {
            const body = await commandBody(c);
            const caller = await gate(c, spec);
            const answer = await door.run(c, body as Body, caller, getCorrelationId(c));
            c.header('Cache-Control', 'private, no-store');
            return c.json(answer);
        });
    }
};
