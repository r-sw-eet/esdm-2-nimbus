// R15-63: AUTH_ISSUER_INSECURE (an issuer over plain HTTP) is for tests only. Outside the dev mode of the app (the
// 1003 console, DEV_CONSOLE=true) the app does not start: exit 78 with a clear message.

import { assert, assertEquals } from '@std/assert';
import { live } from './live.ts';
import { issuerServer, replaceWith, serve, signer, v04App } from './v04DoorsKit.ts';

const ISSUER_EDIT = [{ file: 'wiring/auth.yaml', from: 'key: ${AUTH_PUBLIC_KEY}', to: 'issuer: ${OIDC_ISSUER}' }];
const BASE = {
    targets: ['nimbus-postgres' as const],
    files: replaceWith(await v04App('v04-actors', 'nimbus-postgres', ISSUER_EDIT)),
};

// blueprint-test: R15-63.insecure-issuer-tests-only
live('AUTH_ISSUER_INSECURE exits 78 outside dev mode and works in dev mode', BASE, async (app) => {
    const key = await signer('EdDSA', 'k1');
    const issuer = issuerServer(() => [key.jwk]);
    try {
        const prod = app.start('api', { OIDC_ISSUER: issuer.url, AUTH_ISSUER_INSECURE: 'true', HTTP_PORT: '0' });
        const code = await Promise.race([prod.exit, new Promise<number>((r) => setTimeout(() => r(-1), 60_000))]);
        if (code === -1) await prod.stop();
        assertEquals(code, 78, prod.output());
        assert(prod.output().includes('AUTH_ISSUER_INSECURE is for tests only'), prod.output());

        const dev = await serve(app, { OIDC_ISSUER: issuer.url, AUTH_ISSUER_INSECURE: 'true', DEV_CONSOLE: 'true' });
        await dev.stop();
    } finally {
        await issuer.close();
    }
});
