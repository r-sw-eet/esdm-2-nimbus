// The client contract of 1004 (R15-52, R15-53): openapi.json written at generate time, served as the same bytes,
// every operation with exactly the answers its door can give.

import { assert, assertEquals } from '@std/assert';
import { familyApp } from './family.ts';
import { live } from './live.ts';
import { call, replaceWith, serve, v04App } from './v04DoorsKit.ts';
import { optionsApp } from './v04W3DoorsKit.ts';

// deno-lint-ignore no-explicit-any -- the document is read field by field
type Doc = any;

const documentOf = (files: Map<string, string>): Doc => JSON.parse(files.get('openapi.json')!);

/** The answer codes of one operation, in order. */
const answers = (doc: Doc, path: string, method = 'post'): string[] => Object.keys(doc.paths[path][method].responses);

// blueprint-test: R15-52.openapi-same-bytes
live('the served /openapi.json is the generated file, byte for byte, public for a minute', {
    files: replaceWith(await v04App('v04-actors', 'nimbus-postgres')),
    targets: ['nimbus-postgres'],
    env: {
        AUTH_PUBLIC_KEY:
            '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAGb9ECWmEzf6FQbrBZ9w7lshQhqowtrbLDFw4rXAxZuE=\n-----END PUBLIC KEY-----\n',
    },
}, async (app) => {
    const api = await serve(app);
    try {
        const served = await fetch(api.url + '/openapi.json');
        const bytes = new Uint8Array(await served.arrayBuffer());
        assertEquals(served.status, 200);
        assertEquals(served.headers.get('cache-control'), 'public, max-age=60');
        assertEquals(served.headers.get('content-type'), 'application/json');
        assertEquals(bytes, new TextEncoder().encode(app.files.get('openapi.json')!));
        assertEquals(await Deno.readTextFile(`${app.dir}/openapi.json`), app.files.get('openapi.json'));
    } finally {
        await api.stop();
    }
});

live('R15-52.openapi-same-bytes: an app without 0.4 serves its contract too', { example: 'library' }, async (app) => {
    const api = await serve(app);
    try {
        const served = await call(api.url + '/openapi.json');
        assertEquals([served.status, served.text], [200, app.files.get('openapi.json')]);
        assertEquals(served.body.openapi, '3.1.0');
    } finally {
        await api.stop();
    }
});

// blueprint-test: R15-53.openapi-answers
Deno.test('R15-53.openapi-answers: each operation lists exactly the answers its door can give', async () => {
    const actors = documentOf(await v04App('v04-actors', 'nimbus-esdb'));
    // A door behind actors: every refusal of the token and the actor list.
    assertEquals(answers(actors, '/companies/list-company'), ['200', '400', '401', '403', '409', '413', '503']);
    // A public door of an app with tokens: a token it gets is still checked, but nobody is forbidden.
    assertEquals(answers(actors, '/inquiries/send-inquiry'), ['200', '400', '401', '409', '413', '503']);
    assertEquals(answers(actors, '/inquiries/list-my-inquiries', 'get'), ['200', '400', '401', '403', '503']);
    assertEquals(actors.paths['/companies/list-company'].post.security, [{ bearerAuth: [] }]);
    assertEquals(actors.paths['/inquiries/send-inquiry'].post.security, [{}, { bearerAuth: [] }]);

    const uploads = documentOf(await v04App('v04-uploads', 'nimbus-esdb'));
    const logo = uploads.paths['/listing/set-company-logo'].post;
    // 0.5 adds 422 FILE_INFECTED to every upload door (R16-2).
    assertEquals(Object.keys(logo.responses), ['200', '400', '409', '413', '415', '422', '503']);
    assertEquals(Object.keys(logo.requestBody.content), ['multipart/form-data']);
    assertEquals(uploads.components.schemas.SetCompanyLogoCommand.properties.logo.format, 'binary');
    assertEquals(logo.security, undefined);
    assertEquals(Object.keys(uploads.paths['/files/{id}'].get.responses), ['200', '403', '404', '503']);

    const flags = documentOf(await optionsApp('v04-flags', 'nimbus-esdb', { flags: 'url' }));
    assertEquals(answers(flags, '/billing/create-charge'), ['200', '400', '409', '413', '501', '503']);
    assertEquals(answers(flags, '/billing/place-order'), ['200', '400', '409', '413', '503']);

    const signIn = documentOf(await v04App('v04-sign-in', 'nimbus-postgres'));
    assertEquals(answers(signIn, '/auth/sign-in'), ['200', '400', '401', '413', '429', '503']);
    assertEquals(Object.keys(signIn.paths['/auth/sign-in'].post.responses['429'].headers), ['Retry-After']);
    assertEquals(answers(signIn, '/auth/reset-request'), ['202', '400', '413', '503']);
    assertEquals(answers(signIn, '/auth/change-password'), ['200', '400', '401', '403', '413', '503']);
    assertEquals(
        signIn.paths['/auth/sign-in'].post.responses['200'].content['application/json'].schema,
        { $ref: '#/components/schemas/TokenPair' },
    );

    const library = documentOf(await familyApp('library', 'nimbus-postgres'));
    for (const [path, item] of Object.entries(library.paths as Record<string, Doc>)) {
        for (const [method, operation] of Object.entries(item as Record<string, Doc>)) {
            const codes = Object.keys(operation.responses);
            // Without tokens, uploads and flags no door answers 401, 403, 415, 429 or 501; an inbound route has its token.
            const inbound = operation.tags.includes('inbound');
            const never = ['403', '415', '429', '501', ...(inbound ? [] : ['401'])];
            assertEquals(codes.filter((c) => never.includes(c)), [], `${method} ${path}`);
            if (inbound) assert(codes.includes('401'), `${method} ${path} checks its token`);
            for (const code of codes.filter((c) => !c.startsWith('2'))) {
                assertEquals(
                    operation.responses[code].content['application/json'].schema,
                    { $ref: '#/components/schemas/Error' },
                );
            }
        }
    }
    const ids = Object.values(library.paths as Record<string, Doc>).flatMap((item) =>
        Object.values(item as Record<string, Doc>).map((operation) => operation.operationId)
    );
    assertEquals(new Set(ids).size, ids.length, 'operation ids are unique');
    assert(/^\d+\.\d+\.\d+\+[0-9a-f]{12}$/.test(library.info.version), library.info.version);
});

Deno.test('an inbound route calls its command as the system of the wiring (0004 section 9)', async () => {
    const files = await optionsApp('external-systems', 'nimbus-postgres', {}, [{
        file: 'external-systems/inbound/psp.yaml',
        from: '    capability: receive-payment-settled\n',
        to: '    capability: receive-payment-settled\n    actor: payment-provider\n',
    }]);
    assert(
        files.get('src/external/routes.ts')!.includes(
            "caller: { ...ANONYMOUS, actors: ['payment-provider'], system: 'receive-payment-settled' },",
        ),
    );
    const contract = documentOf(files);
    assertEquals(answers(contract, '/hooks/psp/payment-settled'), ['200', '400', '401', '409', '413', '503']);
    assertEquals(contract.paths['/hooks/psp/payment-settled'].post.security, [{ receivePaymentSettledToken: [] }]);
});
