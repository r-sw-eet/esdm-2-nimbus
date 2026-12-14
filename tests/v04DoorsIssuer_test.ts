// Keys from an OIDC issuer (0011): discovery at boot, readiness until the first key set, rotation without restart.

import { assert, assertEquals } from '@std/assert';
import { live } from './live.ts';
import { bearer, call, claims, issuerServer, replaceWith, serve, signer, v04App } from './v04DoorsKit.ts';

const ISSUER_EDIT = [{ file: 'wiring/auth.yaml', from: 'key: ${AUTH_PUBLIC_KEY}', to: 'issuer: ${OIDC_ISSUER}' }];
const app = await v04App('v04-actors', 'nimbus-postgres', ISSUER_EDIT);
const BASE = { targets: ['nimbus-postgres' as const], files: replaceWith(app) };

const health = async (url: string) => (await call(url + '/health')).body.status.auth;

// blueprint-test: R15-10.key-rotation
live('a new kid of the issuer passes without a restart; a failed refresh keeps the old keys', BASE, async (app) => {
    const first = await signer('ES256', 'k1');
    const second = await signer('RS256', 'k2');
    let served = [first.jwk];
    const issuer = issuerServer(() => served, 2);
    const api = await serve(app, { OIDC_ISSUER: issuer.url, AUTH_ISSUER_INSECURE: 'true', DEV_CONSOLE: 'true' });
    try {
        const query = api.url + '/inquiries/list-my-inquiries';
        const of = async (key: typeof first) =>
            (await call(query, { headers: bearer(await key.sign(claims({ iss: issuer.url }))) })).status;
        assertEquals([await of(first), await of(second)], [200, 401]);
        assertEquals(await health(api.url), 'issuer');
        served = [second.jwk];
        // An unknown kid refreshes the key set at most once per KEYS_REFRESH_MIN_MS.
        const deadline = Date.now() + 45_000;
        while (await of(second) !== 200) {
            assert(Date.now() < deadline, 'the new key was not picked up');
            await new Promise((resolve) => setTimeout(resolve, 1000));
        }
        assertEquals(await of(first), 401);
        issuer.setUp(false);
        // The cached set is older than its max-age now: the refresh fails, the keys stay, health says degraded.
        await new Promise((resolve) => setTimeout(resolve, 2500));
        assertEquals(await of(second), 200);
        assertEquals(await health(api.url), 'degraded');
    } finally {
        await api.stop();
        await issuer.close();
    }
});

// blueprint-test: R15-11.not-ready-without-keys
live('with the issuer down at boot the app is not ready, and becomes ready when it answers', BASE, async (app) => {
    const key = await signer('EdDSA', 'k1');
    const issuer = issuerServer(() => [key.jwk]);
    issuer.setUp(false);
    const api = await serve(
        app,
        { OIDC_ISSUER: issuer.url, AUTH_ISSUER_INSECURE: 'true', DEV_CONSOLE: 'true' },
        'all',
        false,
    );
    try {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const waiting = await call(api.url + '/health/ready');
        assertEquals([waiting.status, waiting.body.details.errorCode], [503, 'STARTING']);
        assertEquals(waiting.body.message, 'the keys of the token check are not loaded yet');
        assertEquals(await health(api.url), 'starting');
        issuer.setUp(true);
        const deadline = Date.now() + 30_000;
        while ((await call(api.url + '/health/ready')).status !== 200) {
            assert(Date.now() < deadline, 'the app did not become ready: ' + api.output());
            await new Promise((resolve) => setTimeout(resolve, 250));
        }
        const token = await key.sign(claims({ iss: issuer.url }));
        assertEquals((await call(api.url + '/inquiries/list-my-inquiries', { headers: bearer(token) })).status, 200);
    } finally {
        await api.stop();
        await issuer.close();
    }
});
