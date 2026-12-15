// The gate of a door in a running app (0004, R15-1 to R15-5, R15-20): token, actors, acting-as, refusal order.

import { assert, assertEquals, assertNotEquals } from '@std/assert';
import postgres from 'postgres';
import { live } from './live.ts';
import {
    bearer,
    call,
    claims,
    hmacToken,
    noneToken,
    nowS,
    postJson,
    replaceWith,
    serve,
    signer,
    v04App,
} from './v04DoorsKit.ts';

const TARGETS = { targets: ['nimbus-postgres' as const] };
const key = await signer('EdDSA');
const other = await signer('EdDSA');
const ACTORS = {
    ...TARGETS,
    files: replaceWith(await v04App('v04-actors', 'nimbus-postgres')),
    env: { AUTH_PUBLIC_KEY: key.publicPem },
};

const storedEvents = async (url: string): Promise<number> => {
    const sql = postgres(url, { max: 1, onnotice: () => {} });
    try {
        const rows = await sql`SELECT count(*)::int AS n FROM eventstore`.catch(() => [{ n: 0 }]);
        return rows[0].n as number;
    } finally {
        await sql.end();
    }
};

// blueprint-test: R15-1.order-of-refusals
live('a request that breaks every check answers only the first refusal, and nothing is stored', ACTORS, async (app) => {
    const api = await serve(app);
    try {
        const door = api.url + '/companies/list-company';
        const admin = await key.sign(claims());
        const support = await key.sign(claims({ roles: ['support-agent'] }));
        const broken = { id: 'c-a' };
        const notJson = await call(door, {
            method: 'POST',
            body: '{',
            headers: { 'content-type': 'application/json' },
        });
        assertEquals([notJson.status, notJson.body.details.errorCode], [400, 'INVALID_BODY']);
        const noToken = await postJson(door, broken);
        assertEquals([noToken.status, noToken.body.details.errorCode], [401, 'TOKEN_MISSING']);
        const wrongActor = await postJson(door, broken, bearer(admin));
        assertEquals([wrongActor.status, wrongActor.body.details], [403, {
            errorCode: 'FORBIDDEN',
            door: 'list-company',
            actors: ['support-agent'],
        }]);
        const acting = await key.sign(claims({ roles: ['company-admin'], act: { sub: 'staff-1' } }));
        const closed = await postJson(api.url + '/companies/delist-company', broken, bearer(acting));
        assertEquals([closed.status, closed.body.details.errorCode], [401, 'ACTING_SESSION_CLOSED']);
        const fields = await postJson(door, broken, bearer(support));
        assertEquals([fields.status, fields.body.error], [400, 'INVALID_INPUT']);
        assertEquals(await storedEvents(app.env.POSTGRES_URL), 0);
    } finally {
        await api.stop();
    }
});

// blueprint-test: R15-2.token-only-from-header
live('a token in the query string, a cookie or another scheme is a missing token', ACTORS, async (app) => {
    const api = await serve(app);
    try {
        const token = await key.sign(claims());
        const query = api.url + '/inquiries/list-my-inquiries';
        const asked = [
            await call(`${query}?access_token=${token}`),
            await call(query, { headers: { cookie: `access_token=${token}; token=${token}` } }),
            await call(query, { headers: { authorization: `Basic ${token}` } }),
            await call(query, { headers: { authorization: token } }),
        ];
        assertEquals(asked.map((a) => [a.status, a.body.details.errorCode]), Array(4).fill([401, 'TOKEN_MISSING']));
        const passed = await call(query, { headers: bearer(token) });
        assertEquals(passed.status, 200, passed.text);
    } finally {
        await api.stop();
    }
});

// blueprint-test: R15-3.same-401-body
live('expired, wrong signature, wrong audience and wrong algorithm answer byte-equal bodies', ACTORS, async (app) => {
    const api = await serve(app);
    try {
        const es = await signer('ES256');
        const tokens = [
            await key.sign(claims({ exp: nowS() - 3600 })),
            await other.sign(claims()),
            await key.sign(claims({ aud: 'another-product' })),
            await es.sign(claims()),
            await hmacToken(key.publicPem, claims()),
            noneToken(claims()),
            'not-a-token',
        ];
        const query = api.url + '/companies/list-companies';
        const answers = await Promise.all(tokens.map((token) => call(query, { headers: bearer(token) })));
        assertEquals(answers.map((a) => a.status), tokens.map(() => 401));
        assertEquals(new Set(answers.map((a) => a.text)).size, 1, answers.map((a) => a.text).join('\n'));
        assertEquals(answers[0].body.details.errorCode, 'TOKEN_INVALID');
        // The reason is in the log with the key id, the token is not.
        assert(api.output().includes('token refused: the token expired'), api.output());
        for (const token of tokens) assert(!api.output().includes(token), 'a token is in the log');
    } finally {
        await api.stop();
    }
});

// blueprint-test: R15-4.private-cache
live('a gated query answers Cache-Control private, no-store; a public one does not', ACTORS, async (app) => {
    const api = await serve(app);
    try {
        const gated = api.url + '/inquiries/list-my-inquiries';
        const passed = await call(gated, { headers: bearer(await key.sign(claims())) });
        const refused = await call(gated);
        const open = await call(api.url + '/companies/list-companies');
        assertEquals([passed.status, refused.status, open.status], [200, 401, 200]);
        assertEquals(passed.headers.get('cache-control'), 'private, no-store');
        assertEquals(refused.headers.get('cache-control'), 'private, no-store');
        assertNotEquals(open.headers.get('cache-control'), 'private, no-store');
    } finally {
        await api.stop();
    }
});

// blueprint-test: R15-5.auth-config-exits-78
live('two of key, issuer and issue, no audience, or a key that is not set exit 78', ACTORS, async (app) => {
    const cases: [string, string, Record<string, string>][] = [
        ['two', 'auth:\n  key: ${AUTH_PUBLIC_KEY}\n  issuer: https://id.example.org\n  audience: x\n', {}],
        ['no audience', 'auth:\n  key: ${AUTH_PUBLIC_KEY}\n', {}],
        ['unset key', 'auth:\n  key: ${AUTH_PUBLIC_KEY}\n  audience: x\n', { AUTH_PUBLIC_KEY: '' }],
        ['no key type', 'auth:\n  key: ${AUTH_PUBLIC_KEY}\n  audience: x\n', { AUTH_PUBLIC_KEY: 'short' }],
        ['missing file', '', { AUTH_FILE: 'nowhere.yaml' }],
    ];
    const codes = [];
    for (const [name, text, env] of cases) {
        if (text !== '') await Deno.writeTextFile(`${app.dir}/auth.yaml`, text);
        const api = app.start('api', { HTTP_PORT: '0', ...env });
        const code = await Promise.race([api.exit, new Promise((resolve) => setTimeout(resolve, 60_000, 'running'))]);
        await api.stop();
        codes.push([name, code, api.output().includes('configuration error: auth')]);
    }
    assertEquals(codes, cases.map(([name]) => [name, 78, true]));
});

// blueprint-test: R15-20.acting-refused
live('an acting token never passes without its session; the door that refuses it answers 403', ACTORS, async (app) => {
    // The acting sessions come with the access context; until then the gate refuses every acting token (401), and
    // the 403 of a refusing door is shown with the session check set to open.
    const answer = await app.ask(
        `
import { Hono } from 'hono';
import { toHttp } from './src/shared/errors.ts';
import { gate, prepareAuth, setActingSessionCheck } from './src/shared/gate.ts';
await prepareAuth({ actors: ['company-admin', 'support-agent'], actingAs: ['support-agent'] });
const web = new Hono();
web.onError((error, c) => c.json(toHttp(error).body, toHttp(error).status as 401));
const refusing = { name: 'delist-company', path: 'companies/delist-company', actors: ['company-admin'], refusesActingAs: true, needsConfirmed: false };
const open = { ...refusing, name: 'change-company-profile', path: 'companies/change-company-profile', refusesActingAs: false };
web.post('/refusing', async (c) => c.json(await gate(c, refusing)));
web.post('/open', async (c) => c.json(await gate(c, open)));
const ask = async (path, token) => {
    const r = await web.request(path, { method: 'POST', headers: { authorization: 'Bearer ' + token } });
    return [r.status, await r.json()];
};
const out = [await ask('/refusing', input.acting)];
setActingSessionCheck(async (real, subject) => real === 'staff-1' && subject === 'u-1');
out.push(await ask('/refusing', input.acting), await ask('/open', input.acting), await ask('/refusing', input.plain));
return out;`,
        {
            acting: await key.sign(claims({ act: { sub: 'staff-1' } })),
            plain: await key.sign(claims()),
        },
        { AUTH_PUBLIC_KEY: key.publicPem },
    );
    assertEquals(answer[0][0], 401);
    assertEquals(answer[0][1].details.errorCode, 'ACTING_SESSION_CLOSED');
    assertEquals(answer[1], [403, {
        error: 'FORBIDDEN',
        message: 'delist-company refuses an acting token',
        details: { errorCode: 'ACTING_AS_REFUSED', door: 'delist-company' },
    }]);
    assertEquals([answer[2][0], answer[2][1].subject, answer[2][1].realSubject], [200, 'u-1', 'staff-1']);
    assertEquals([answer[3][0], answer[3][1].realSubject], [200, null]);
});
