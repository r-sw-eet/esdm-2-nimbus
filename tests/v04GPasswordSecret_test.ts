// R15-62: the `secrets` row of the register event owns the password hash; `sign_in_accounts` keeps no copy, and
// sign-in, a password change and a reset all go through that row, on both targets.

import { assert, assertEquals, assertNotEquals } from '@std/assert';
import postgres from 'postgres';
import { freshDatabase } from './stores.ts';
import { live } from './live.ts';
import { bearer, deliveryServer, postJson, replaceWith, serve, signer, v04App } from './v04DoorsKit.ts';
import type { TargetName } from './family.ts';

const own = await signer('EdDSA');
const PASSWORD = 'correct horse battery';
const KEY = 'account/a-1/password';
const apps = new Map<TargetName, Map<string, string>>();
for (const target of ['nimbus-postgres', 'nimbus-esdb'] as const) apps.set(target, await v04App('v04-sign-in', target));

for (const target of apps.keys()) {
    const pgUrl = target === 'nimbus-esdb' ? await freshDatabase() : null;
    // blueprint-test: R15-62.password-in-secrets-only
    live('the secrets row owns the password hash; sign-in has no copy', {
        targets: [target],
        files: replaceWith(apps.get(target)!),
        env: { AUTH_PRIVATE_KEY: own.privatePem, ...(pgUrl === null ? {} : { PG_URL: pgUrl }) },
    }, async (app) => {
        const delivery = deliveryServer();
        const api = await serve(app, { SIGN_IN_DELIVERY_URL: delivery.url });
        const sql = postgres(pgUrl ?? app.env.POSTGRES_URL, { max: 1, onnotice: () => {} });
        const signIn = (password: string) => postJson(api.url + '/auth/sign-in', { name: 'ada@example.org', password });
        const sealed = async () => (await sql`SELECT kind, value FROM secrets WHERE key = ${KEY}`)[0];
        try {
            const registered = await postJson(api.url + '/accounts/register', {
                id: 'a-1',
                email: 'ada@example.org',
                password: PASSWORD,
            });
            assertEquals(registered.status, 200, registered.text);
            const columns = await sql`
                SELECT column_name FROM information_schema.columns WHERE table_name = 'sign_in_accounts'`;
            assertEquals(columns.map((c) => c.column_name).includes('hash'), false, 'sign_in_accounts.hash');
            const first = await sealed();
            assertEquals(first.kind, 'hash');
            assert(String(first.value).startsWith('$argon2id$'), String(first.value).slice(0, 10));
            const pair = (await signIn(PASSWORD)).body;
            assert(typeof pair.accessToken === 'string', JSON.stringify(pair));

            const changed = await postJson(
                api.url + '/auth/change-password',
                { currentPassword: PASSWORD, newPassword: 'another password' },
                bearer(pair.accessToken),
            );
            assertEquals(changed.status, 204, changed.text);
            assertNotEquals((await sealed()).value, first.value);
            assertEquals([(await signIn(PASSWORD)).status, (await signIn('another password')).status], [401, 200]);

            // The row is the only place sign-in reads: putting the first hash back brings the first password back.
            await sql`UPDATE secrets SET value = ${first.value} WHERE key = ${KEY}`;
            assertEquals([(await signIn(PASSWORD)).status, (await signIn('another password')).status], [200, 401]);

            await sql`DELETE FROM secrets WHERE key = ${KEY}`;
            const gone = await signIn(PASSWORD);
            assertEquals([gone.status, gone.body.details.errorCode], [401, 'SIGN_IN_FAILED']);
        } catch (error) {
            throw new Error(`${(error as Error).message}\n--- app output ---\n${api.output().slice(-3000)}`);
        } finally {
            await sql.end();
            await api.stop();
            await delivery.close();
        }
    });
}
