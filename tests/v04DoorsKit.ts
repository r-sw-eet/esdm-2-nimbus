// The apps and tokens of the 0.4 door tests: models with their auth.yaml, keys made per run, an app started on its
// own port, and a tiny OIDC issuer served from the test.

import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import { loadAuth } from '../src/model/auth.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { loadWiring } from '../src/model/wiring.ts';
import { type Edit, exampleDir, type TargetName } from './family.ts';
import { freePort, type Started } from './live.ts';

/** The files of a repo example generated with its `auth.yaml`, as the CLI does. */
export const v04App = async (example: string, target: TargetName, edits: Edit[] = []): Promise<Map<string, string>> => {
    const dir = await exampleDir(example, edits);
    try {
        const model = createModel(await loadDirectory(`${dir}/model`));
        model.wiring = await loadWiring(`${dir}/model`, null);
        model.auth = await loadAuth(`${dir}/model`, null);
        const adapter = target === 'nimbus-esdb' ? new NimbusEventSourcingDbAdapter() : new NimbusPostgresAdapter();
        return adapter.generate(model, { appName: example }).files();
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

/** Puts the files of `app` in place of what a live test generated. */
export const replaceWith = (app: Map<string, string>) => (files: Map<string, string>): void => {
    files.clear();
    for (const [path, text] of app) files.set(path, text);
};

const enc = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)));
export const base64url = (bytes: Uint8Array): string =>
    btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const pem = (der: ArrayBuffer, label: string): string =>
    `-----BEGIN ${label}-----\n${
        btoa(String.fromCharCode(...new Uint8Array(der))).replace(/.{64}/g, '$&\n')
    }\n-----END ${label}-----\n`;

export type Signer = {
    alg: 'EdDSA' | 'ES256' | 'RS256' | 'HS256' | 'none';
    kid: string | null;
    publicPem: string;
    privatePem: string;
    jwk: Record<string, unknown>;
    sign: (payload: Record<string, unknown>, header?: Record<string, unknown>) => Promise<string>;
};

/** A fresh key pair and a function that signs tokens with it. */
export const signer = async (
    alg: 'EdDSA' | 'ES256' | 'RS256' = 'EdDSA',
    kid: string | null = null,
): Promise<Signer> => {
    const params = alg === 'EdDSA'
        ? { gen: { name: 'Ed25519' }, sign: { name: 'Ed25519' } }
        : alg === 'ES256'
        ? { gen: { name: 'ECDSA', namedCurve: 'P-256' }, sign: { name: 'ECDSA', hash: 'SHA-256' } }
        : {
            gen: {
                name: 'RSASSA-PKCS1-v1_5',
                modulusLength: 2048,
                publicExponent: new Uint8Array([1, 0, 1]),
                hash: 'SHA-256',
            },
            sign: { name: 'RSASSA-PKCS1-v1_5' },
        };
    const pair = await crypto.subtle.generateKey(params.gen, true, ['sign', 'verify']) as CryptoKeyPair;
    const jwk = {
        ...(await crypto.subtle.exportKey('jwk', pair.publicKey)),
        ...(kid === null ? {} : { kid }),
        use: 'sig',
    };
    delete (jwk as Record<string, unknown>)['key_ops'];
    delete (jwk as Record<string, unknown>)['ext'];
    return {
        alg,
        kid,
        publicPem: pem(await crypto.subtle.exportKey('spki', pair.publicKey), 'PUBLIC KEY'),
        privatePem: pem(await crypto.subtle.exportKey('pkcs8', pair.privateKey), 'PRIVATE KEY'),
        jwk,
        sign: async (payload, header = {}) => {
            const input = `${enc({ alg, typ: 'JWT', ...(kid === null ? {} : { kid }), ...header })}.${enc(payload)}`;
            const signature = await crypto.subtle.sign(params.sign, pair.privateKey, new TextEncoder().encode(input));
            return `${input}.${base64url(new Uint8Array(signature))}`;
        },
    };
};

/** An HS256 token with a shared secret. */
export const hmacToken = async (secret: string, payload: Record<string, unknown>, header = {}): Promise<string> => {
    const key = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        [
            'sign',
        ],
    );
    const input = `${enc({ alg: 'HS256', typ: 'JWT', ...header })}.${enc(payload)}`;
    return `${input}.${
        base64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(input))))
    }`;
};

/** An unsigned token (`alg: none`). */
export const noneToken = (payload: Record<string, unknown>): string =>
    `${enc({ alg: 'none', typ: 'JWT' })}.${enc(payload)}.`;

export const nowS = (): number => Math.floor(Date.now() / 1000);

/** The claims of a token of the actors example. */
export const claims = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    sub: 'u-1',
    tenant: 'c-a',
    roles: ['company-admin'],
    aud: 'directory-test',
    iat: nowS(),
    exp: nowS() + 600,
    ...over,
});

/** The api of a live app on a port of its own, ready or not. */
export const serve = async (
    app: { start: (role: 'api' | 'all', env: Record<string, string>) => Started },
    env: Record<string, string> = {},
    role: 'api' | 'all' = 'all',
    ready = true,
): Promise<Started & { url: string }> => {
    const port = freePort();
    const url = `http://127.0.0.1:${port}`;
    const started = app.start(role, { HTTP_PORT: String(port), ...env });
    const answers = async (path: string) => {
        const answer = await fetch(url + path).catch(() => null);
        await answer?.body?.cancel();
        return answer;
    };
    const deadline = Date.now() + 90_000;
    for (;;) {
        const answer = await answers(ready ? '/health/ready' : '/health');
        if (answer !== null && (!ready || answer.ok)) break;
        if (Date.now() > deadline) {
            await started.stop();
            throw new Error('the api does not start: ' + started.output());
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return { ...started, url };
};

// deno-lint-ignore no-explicit-any -- the tests read the JSON answers field by field
export type Answer = { status: number; headers: Headers; text: string; body: any };

/** One HTTP call with its answer read. */
export const call = async (url: string, init: RequestInit = {}): Promise<Answer> => {
    const response = await fetch(url, init);
    const text = await response.text();
    let body: unknown = null;
    try {
        body = JSON.parse(text);
    } catch {
        body = text;
    }
    return { status: response.status, headers: response.headers, text, body };
};

export const postJson = (url: string, body: unknown, headers: Record<string, string> = {}): Promise<Answer> =>
    call(url, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json', ...headers },
    });

export const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });

/** A small OIDC issuer: discovery and a key set that a test may change while it runs. */
export const issuerServer = (keys: () => Record<string, unknown>[], maxAge = 3600) => {
    let up = true;
    let url = '';
    const server: Deno.HttpServer<Deno.NetAddr> = Deno.serve(
        { hostname: '127.0.0.1', port: 0, onListen: () => {} },
        (request: Request): Response => {
            if (!up) return new Response('down', { status: 503 });
            const path = new URL(request.url).pathname;
            if (path === '/.well-known/openid-configuration') {
                return Response.json({ issuer: url, jwks_uri: `${url}/jwks` });
            }
            if (path === '/jwks') {
                return Response.json({ keys: keys() }, {
                    headers: { 'cache-control': `max-age=${maxAge}` },
                });
            }
            return new Response('no', { status: 404 });
        },
    );
    url = `http://127.0.0.1:${server.addr.port}`;
    return {
        url,
        setUp: (value: boolean) => void (up = value),
        close: () => server.shutdown(),
    };
};

/** Collects what the app hands to its sign-in delivery stub. */
export const deliveryServer = () => {
    const got: { account: string; purpose: string; token: string }[] = [];
    const server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen: () => {} }, async (request) => {
        got.push(await request.json());
        return new Response(null, { status: 204 });
    });
    return { url: `http://127.0.0.1:${server.addr.port}`, got, close: () => server.shutdown() };
};
