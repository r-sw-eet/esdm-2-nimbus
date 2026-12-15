// A custom file or image field is an upload field of its record's multipart doors (0017 section 1, R15-90).

import { assertEquals, assertMatch } from '@std/assert';
import { BOTH, live, type Options } from './live.ts';
import { freshDatabase } from './stores.ts';
import { bearer, call, claims, postJson, serve, signer } from './v04DoorsKit.ts';
import { systemApp } from './v04SystemKit.ts';

const key = await signer('EdDSA');
const options: Record<string, Options> = {};
for (const target of BOTH) {
    options[target] = {
        targets: [target],
        files: await systemApp('v04-field-types', target),
        env: { AUTH_PUBLIC_KEY: key.publicPem, ...(target === 'nimbus-esdb' ? { PG_URL: await freshDatabase() } : {}) },
    };
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const png = (size: number) => {
    const bytes = new Uint8Array(size);
    bytes.set(PNG);
    return new Blob([bytes], { type: 'image/png' });
};

for (const target of BOTH) {
    // blueprint-test: R15-90.custom-upload
    live(
        'a custom image field takes a file part, refuses one above its upload-max and a text value',
        options[target],
        async (app) => {
            const api = await serve(app);
            try {
                const admin = bearer(
                    await key.sign(claims({ sub: 'u-adm', tenant: 't-1', roles: ['site-admin'], aud: 'sites-test' })),
                );
                const defined = await postJson(
                    api.url + '/custom-fields/define-field',
                    { record: 'site', name: 'badge', type: 'image', 'upload-max': '2KB' },
                    admin,
                );
                assertEquals(defined.status, 200, defined.text);
                const register = (id: string, badge: Blob | Record<string, unknown> | null) => {
                    const form = new FormData();
                    form.append('id', JSON.stringify(id));
                    form.append('title', JSON.stringify('Hall ' + id));
                    if (badge instanceof Blob) form.append('customFields.badge', badge, 'badge.png');
                    else if (badge !== null) form.append('customFields', JSON.stringify(badge));
                    return call(api.url + '/registry/register-site', { method: 'POST', body: form, headers: admin });
                };
                const small = await register('s-1', png(1_000));
                const big = await register('s-2', png(3_000));
                const text = await register('s-3', { badge: 'file_01M9VE5KPK9J2P8A0B5HEFSQ1N' });
                assertEquals(small.status, 200, small.text);
                assertEquals([big.status, text.status, text.body?.details?.issues], [413, 400, [{
                    path: ['data', 'customFields', 'badge'],
                    rule: 'upload',
                    message: 'an upload field takes a file',
                }]]);
                let row: Record<string, unknown> | undefined;
                for (let tries = 0; tries < 100 && row === undefined; tries++) {
                    const listed = await call(api.url + '/registry/list-sites', { headers: admin });
                    row = (listed.body?.items ?? []).find((item: { id: string }) => item.id === 's-1');
                    if (row === undefined) await new Promise((resolve) => setTimeout(resolve, 100));
                }
                assertMatch(
                    String((row?.customFields as Record<string, unknown> | undefined)?.badge),
                    /^file_[0-9A-Z]{26}$/,
                );
            } finally {
                await api.stop();
            }
        },
    );
}
