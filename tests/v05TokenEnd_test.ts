// Early token end without stores (R16-47 to R16-49): which apps get it, where its lines land, and the claims a
// logout token needs.

import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { askApp } from './family.ts';
import { usesTokenEnd } from '../src/adapter/nimbus/v05/tokenEnd.ts';
import { AUTH, CLIENT_ID, PEOPLE, peopleApp, peopleModel } from './v05TokenEndKit.ts';

const NO_PERSONAL = PEOPLE.replaceAll('x-data-class: personal', 'x-data-class: none')
    .replace('    esdm-extensions.io/forget: "true"\n', '');
const KEY = 'auth:\n  key: ${AUTH_PUBLIC_KEY}\n  audience: people\n';
const ISSUE = 'auth:\n  issue:\n    privateKey: ${AUTH_ISSUE_KEY}\n  audience: people\n';

Deno.test('the part is on in key and issuer apps with PostgreSQL or the back-channel door, never in issue mode', async () => {
    assert(usesTokenEnd(await peopleModel()));
    assert(usesTokenEnd(await peopleModel(KEY)));
    assert(usesTokenEnd(await peopleModel(AUTH, NO_PERSONAL)), 'the back-channel door brings PostgreSQL');
    assert(!usesTokenEnd(await peopleModel(KEY, NO_PERSONAL)), 'a key app without PostgreSQL has no table');
    assert(!usesTokenEnd(await peopleModel(ISSUE)), 'own tokens end by their session family');
    assert(!usesTokenEnd(await peopleModel(null)));
});

for (const target of ['nimbus-esdb', 'nimbus-postgres'] as const) {
    Deno.test(`${target}: the gate hook, the forget line, the verb and the back-channel door land in the app`, async () => {
        const app = await peopleApp(target);
        assertStringIncludes(app.get('src/hooks.ts')!, 'setNotBeforeCheck(notBeforeCheck);');
        assertStringIncludes(app.get('src/http.ts')!, "app.post('/auth/backchannel-logout', backChannelLogout);");
        assertStringIncludes(app.get('src/main.ts')!, "await atBoot('token end', () => prepareTokenEnd(true));");
        assertStringIncludes(app.get('src/eventstore/classes.ts')!, '    await endTokens(subject);');
        assertStringIncludes(app.get('src/opsVerbs.ts')!, "'token-end'");
        assert(app.has('src/eventstore/tokenEnd.ts') && app.has('src/eventstore/opsTokenEnd.ts'));
        const keyApp = await peopleApp(target, KEY);
        assert(!keyApp.get('src/http.ts')!.includes('backchannel-logout'), 'no door without logout.backChannel');
        assertStringIncludes(keyApp.get('src/main.ts')!, 'prepareTokenEnd(false)');
    });
}

Deno.test('a logout token needs iat, the back-channel event, sub and jti, and no nonce', async () => {
    const event = { 'http://schemas.openid.net/event/backchannel-logout': {} };
    const good = { iss: 'x', aud: CLIENT_ID, iat: 1, exp: 2, jti: 'j-1', sub: 'p-1', events: event };
    const answer = await askApp(
        await peopleApp('nimbus-esdb'),
        `
import { logoutClaimProblem, notBeforeOf } from './src/eventstore/tokenEnd.ts';
return { problems: input.cases.map((c) => logoutClaimProblem(c)), rounded: [notBeforeOf(1000), notBeforeOf(1999), notBeforeOf(2000)] };`,
        {
            cases: [
                good,
                { ...good, iat: undefined },
                { ...good, events: {} },
                { ...good, events: ['http://schemas.openid.net/event/backchannel-logout'] },
                { ...good, nonce: 'n-1' },
                { ...good, sub: undefined, sid: 's-1' },
                { ...good, sub: '' },
                { ...good, jti: undefined },
            ],
        },
    );
    assertEquals(answer.problems, [
        null,
        'no iat',
        'no back-channel logout event',
        'no back-channel logout event',
        'a nonce',
        'a sid without sub',
        'no sub',
        'no jti',
    ]);
    // R16-48: the next whole second, also when the time is a whole second already.
    assertEquals(answer.rounded, [2, 2, 3]);
});
