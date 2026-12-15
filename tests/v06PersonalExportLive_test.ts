// The personal data export in a running app on real stores (0019): the sections in order, the tenant scope, the record
// of each export and the shape of an unknown subject, on both targets with the private example.

import { assert, assertEquals } from '@std/assert';
import type { TargetName } from './family.ts';
import { type App, BOTH, withApp } from './live.ts';
import { freshDatabase } from './stores.ts';
import { type Answer, bearer, call, claims, replaceWith, serve, signer } from './v04DoorsKit.ts';
import { K1 } from './v05KeyRingKit.ts';
import { generateApp, privateApp, UNPUBLISHED } from './v06Kit.ts';

const key = await signer('EdDSA');
const token = (sub: string, tenant: string | null, roles: string[]) =>
    key.sign(claims({ sub, tenant, roles, aud: 'shop-test' }));
const c42 = await token('c-42', 't-1', ['customer']);
const c77 = await token('c-77', 't-1', ['customer']);
const officer1 = await token('po-1', 't-1', ['privacy-officer']);
const officer2 = await token('po-2', 't-2', ['privacy-officer']);

const generated = async (target: TargetName): Promise<Map<string, string>> => {
    const dir = await privateApp('0019-personal-data-export');
    try {
        const out = await generateApp(dir, target === 'nimbus-esdb' ? 'nimbus-eventsourcingdb' : 'nimbus-postgres');
        assertEquals(out.code, 0, out.log.join('\n'));
        return out.files;
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

const live = (name: string, test: (app: App, url: string) => Promise<void>): void => {
    for (const target of BOTH) {
        Deno.test({
            name: `${target}: ${name}`,
            ignore: UNPUBLISHED === null,
            fn: async () => {
                const files = await generated(target);
                const pg = target === 'nimbus-esdb' ? await freshDatabase() : null;
                await withApp(target, {
                    files: replaceWith(files),
                    env: {
                        AUTH_PUBLIC_KEY: key.publicPem,
                        DEV_CONSOLE: 'true',
                        SECRETS_KEY: K1,
                        SECRETS_KEYS_OLD: '',
                        ...(pg === null ? {} : { PG_URL: pg }),
                    },
                }, async (app) => {
                    const api = await serve(app, {}, 'all');
                    try {
                        await test(app, api.url);
                    } finally {
                        await api.stop();
                    }
                });
            },
        });
    }
};

const post = async (url: string, path: string, as: string, body: unknown): Promise<void> => {
    const answer = await call(`${url}/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...bearer(as) },
        body: JSON.stringify(body),
    });
    assertEquals(answer.status, 200, `${path}: ${answer.text}`);
};

const exportOf = (url: string, path: string, as: string, headers: Record<string, string> = {}): Promise<Answer> =>
    call(`${url}/personal-data/${path}`, { headers: { ...bearer(as), ...headers } });

/** The two customers and the inquiry of c-42 that names c-77. */
const seed = async (url: string): Promise<void> => {
    const register = (id: string, as: string, name: string, email: string) =>
        post(url, 'customers/register-customer', as, { id, name, email, password: 'correct horse' });
    await register('c-42', c42, 'Ada Example', 'ada@example.org');
    await post(url, 'customers/change-email', c42, { id: 'c-42', email: 'ada@example.net' });
    await register('c-77', c77, 'Cy Contact', 'cy@example.org');
    await post(url, 'customers/send-inquiry', c42, {
        id: 'q-1',
        customerId: 'c-42',
        message: 'Where is my parcel?',
        contactId: 'c-77',
        contactName: 'Cy Contact',
    });
};

/** The index is written by its own subscription: wait until the document lists `n` events. */
const settled = async (url: string, path: string, as: string, n: number): Promise<Answer> => {
    const deadline = Date.now() + 60_000;
    for (;;) {
        const got = await exportOf(url, path, as);
        if (got.status === 200 && got.body.events.length >= n) return got;
        if (Date.now() > deadline) throw new Error(`the document of ${path} lists ${got.body?.events?.length} events`);
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
};

const KEYS = [
    'subject',
    'exportedAt',
    'forgotten',
    'values',
    'secrets',
    'customFields',
    'files',
    'account',
    'notifications',
    'events',
    'exports',
    'complete',
];

// blueprint-test: R17-123.document-sections
// blueprint-test: R17-124.history-and-source
// blueprint-test: R17-127.export-recorded
live('the own document holds every section in order, both e-mails oldest first, and lists the earlier export', async (
    _app,
    url,
) => {
    await seed(url);
    const first = await settled(url, 'me', c42, 3);
    assertEquals(Object.keys(first.body), KEYS);
    assertEquals(first.headers.get('Cache-Control'), 'private, no-store');
    const doc = first.body;
    assertEquals(doc.subject, 'c-42');
    assertEquals(doc.account, null);
    assertEquals(doc.notifications, null);
    assertEquals(doc.complete, true);
    const emails = doc.values.filter((v: { field: string }) => v.field.endsWith('.email'));
    assertEquals(emails.map((v: { value: string }) => v.value), ['ada@example.org', 'ada@example.net']);
    assert(doc.values.every((v: { source: string }) => v.source === 'self'));
    assertEquals(doc.secrets.map((s: Record<string, unknown>) => [s.key, s.kind, s.exists]), [
        ['customer/c-42/password', 'hash', true],
    ]);
    assert(
        !first.text.includes('correct horse') && !first.text.includes('$argon2') && !first.text.includes('Cy Contact'),
    );
    assertEquals(doc.exports, []);
    const second = await exportOf(url, 'me', c42);
    assertEquals(second.body.exports.length, 1);
    assertEquals(second.body.exports[0].format, 'json');
    assertEquals(second.body.exports[0].caller.subject, 'c-42');
    // The record holds ids, counts and the hash, never a value.
    const events = await call(`${url}/_dev/events`);
    assert(!JSON.stringify(events.body).includes('ada@example'));
    assert(JSON.stringify(events.body).includes('personal-data-exported'));
});

// blueprint-test: R17-128.tenant-scope
// blueprint-test: R17-121.access-rule
live('an officer of the same tenant gets the values, one of another tenant every list empty; a customer is 403', async (
    _app,
    url,
) => {
    await seed(url);
    const same = await settled(url, 'c-42', officer1, 3);
    assert(same.body.values.some((v: { value: string }) => v.value === 'Ada Example'));
    assertEquals(same.body.secrets.length, 1);
    const other = await exportOf(url, 'c-42', officer2);
    assertEquals(other.status, 200, other.text);
    for (const section of ['values', 'secrets', 'customFields', 'files', 'events']) {
        assertEquals(other.body[section], [], section);
    }
    const refused = await exportOf(url, 'c-42', c77);
    assertEquals(refused.status, 403);
    assertEquals(refused.body.details.errorCode, 'ACCESS_DENIED');
    assertEquals(refused.body.details.door, 'personal-data');
    const unknown = await exportOf(url, 'c-zz', officer1);
    assertEquals(Object.keys(unknown.body), KEYS);
    assertEquals(unknown.body.subject, 'c-zz');
    const html = await exportOf(url, 'c-42', officer1, { Accept: 'text/html' });
    assertEquals(html.status, 406);
    assertEquals(html.body.details.errorCode, 'NOT_ACCEPTABLE');
});
