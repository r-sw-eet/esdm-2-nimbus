// Rate limits, framing and the challenge without stores (R16-5, R16-6, R16-14 to R16-18): the generated door table,
// the bucket vector, the settings file, the challenge vector and the used-challenge map.

import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { askApp } from './family.ts';
import { limitsApp, MODEL } from './v05LimitsKit.ts';
import { usesLimits } from '../src/adapter/nimbus/v05/limits.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';

const app = await limitsApp('nimbus-esdb');
const BUCKETS = JSON.parse(await Deno.readTextFile(new URL('./v05/rate-bucket.json', import.meta.url)));
const CHALLENGES = JSON.parse(await Deno.readTextFile(new URL('./v05/challenge.json', import.meta.url)));

// blueprint-test: R16-5.rate-annotations
Deno.test('door annotations win over the domain default; generated doors take the default under their names', async () => {
    const answer = await askApp(
        app,
        `
import { LIMITS } from './src/limits.ts';
import { limitOf, NO_SETTINGS, parseRateSettings } from './src/shared/rateSettings.ts';
const settings = parseRateSettings(input.settings, LIMITS);
const of = (name, s = NO_SETTINGS) => limitOf(name, LIMITS, s);
return {
    own: of('change-company-profile'),
    keyOnly: of('list-companies'),
    domain: of('delist-company'),
    generated: of('access/grant-role'),
    challenge: of('challenge'),
    unknown: of('no-such-door'),
    raised: of('list-companies', settings),
    off: of('list-company', settings),
    byDefault: of('delist-company', parseRateSettings('rate-limits: { default: 10/1h }', LIMITS)),
    ownOverDefault: of('send-inquiry', parseRateSettings('rate-limits: { default: 10/1h }', LIMITS)),
    burstOnly: of('send-inquiry', parseRateSettings('rate-limits: { doors: { send-inquiry: { burst: 5 } } }', LIMITS)),
};`,
        { settings: 'rate-limits:\n  doors:\n    list-companies: { limit: 3/1m }\n    list-company: { limit: off }\n' },
    );
    assertEquals(answer.own, { count: 2, windowS: 60, burst: 2, key: ['caller', 'tenant'] });
    assertEquals(answer.keyOnly, { count: 1, windowS: 60, burst: 1, key: ['address'] });
    assertEquals(answer.domain, { count: 120, windowS: 60, burst: 120, key: ['caller'] });
    assertEquals(answer.generated, { count: 120, windowS: 60, burst: 120, key: ['caller'] });
    assertEquals(answer.challenge, { count: 30, windowS: 60, burst: 30, key: ['address'] });
    assertEquals(answer.unknown, null);
    assertEquals(answer.raised, { count: 3, windowS: 60, burst: 3, key: ['address'] });
    assertEquals(answer.off, null);
    assertEquals(answer.byDefault, { count: 10, windowS: 3600, burst: 10, key: ['caller'] });
    assertEquals(answer.ownOverDefault, { count: 2, windowS: 60, burst: 2, key: ['address'] });
    assertEquals(answer.burstOnly, { count: 2, windowS: 60, burst: 5, key: ['address'] });
    const table = app.get('src/limits.ts')!;
    assertStringIncludes(
        table,
        "'register': { rate: { limit: null, burst: null, key: null }, challenge: true, open: true },",
    );
    assertStringIncludes(table, "system: ['access/define-role',");
});

Deno.test('the part is used only by a model with a rate mark, a challenge or a settings file', async () => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-limits-used-' });
    try {
        const plain = MODEL.replace('    esdm-extensions.io/rate-limit: 120/1m\n', '')
            .replaceAll(/ {4}esdm-extensions\.io\/rate-(limit|key): .*\n/g, '')
            .replace('    esdm-extensions.io/challenge: "true"\n', '');
        await Deno.writeTextFile(`${dir}/m.esdm.yaml`, plain);
        const model = createModel(await loadDirectory(dir));
        assertEquals(usesLimits(model), false);
        model.rateLimits = { path: 'x', raw: {} };
        assertEquals(usesLimits(model), true);
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
    assert(app.has('src/limits.ts') && app.has('rate-limits.yaml'));
    assertStringIncludes(app.get('src/hooks.ts')!, 'installLimits(LIMITS);');
    assertStringIncludes(app.get('src/main.ts')!, "await atBoot('rate limits', checkLimits);");
    assertStringIncludes(app.get('src/http.ts')!, "app.get('/challenge', challengeRoute);");
    assertStringIncludes(app.get('Dockerfile')!, 'COPY rate-limits.yaml rate-limits.yaml');
});

// blueprint-test: R16-6.bucket-refill
Deno.test('the buckets follow the vector file rate-bucket.json', async () => {
    const answer = await askApp(
        app,
        `
import { Buckets } from './src/shared/rateLimit.ts';
return input.cases.map((c) => {
    const buckets = new Buckets();
    const spec = { key: 'd|address|a', count: c.count, windowS: c.windowS, burst: c.burst };
    return c.steps.map((s) => {
        const a = buckets.take([spec], s.atMs);
        return { atMs: s.atMs, passed: a.passed, remaining: a.remaining, reset: a.reset, retryAfter: a.retryAfter };
    });
});`,
        BUCKETS,
    );
    for (const [i, c] of BUCKETS.cases.entries()) assertEquals(answer[i], c.steps, c.name);
});

// blueprint-test: R16-7.several-keys
Deno.test('several keys take a token from each bucket only when all have one; a tenant factor sizes its buckets', async () => {
    const answer = await askApp(
        app,
        `
import { bucketSpecs, Buckets } from './src/shared/rateLimit.ts';
import { NO_SETTINGS, parseRateSettings } from './src/shared/rateSettings.ts';
import { LIMITS } from './src/limits.ts';
const limit = { count: 2, windowS: 60, burst: 2, key: ['caller', 'tenant'] };
const settings = parseRateSettings('rate-limits: { tenants: { c-b: { factor: 2 } } }', LIMITS);
const who = (subject, tenant) => ({ subject, tenant, actors: [], roles: [], confirmed: false, realSubject: null, system: null });
const buckets = new Buckets();
const take = (caller) => buckets.take(bucketSpecs('door', limit, caller, '192.0.2.1', settings), 0).passed;
return {
    keys: bucketSpecs('door', limit, who('u-ann', 'c-a'), '192.0.2.1', NO_SETTINGS).map((s) => s.key),
    noTenant: bucketSpecs('door', limit, who('u-x', null), '192.0.2.1', NO_SETTINGS).map((s) => s.key),
    anonymous: bucketSpecs('door', { ...limit, key: ['caller', 'address'] }, who(null, null), '192.0.2.1', NO_SETTINGS).map((s) => s.key),
    factor: bucketSpecs('door', limit, who('u-bob', 'c-b'), '192.0.2.1', settings).map((s) => [s.count, s.burst]),
    sharing: [take(who('u-ann', 'c-a')), take(who('u-ann', 'c-a')), take(who('u-al', 'c-a'))],
    ownBucket: [take(who('u-cy', 'c-c')), take(who('u-cy', 'c-c')), take(who('u-dee', 'c-c'))],
};`,
    );
    assertEquals(answer.keys, ['door|caller|u-ann', 'door|tenant|c-a']);
    assertEquals(answer.noTenant, ['door|caller|u-x']);
    assertEquals(answer.anonymous, ['door|caller|192.0.2.1', 'door|address|192.0.2.1']);
    assertEquals(answer.factor, [[4, 4], [4, 4]]);
    assertEquals(answer.sharing, [true, true, false]);
    assertEquals(answer.ownBucket, [true, true, false]);
});

// blueprint-test: R16-9.settings-file
Deno.test('the settings file refuses a door the app lacks, an unknown key and a bad value, with the path', async () => {
    const answer = await askApp(
        app,
        `
import { LIMITS } from './src/limits.ts';
import { parseRateSettings } from './src/shared/rateSettings.ts';
return input.map((text) => {
    try {
        parseRateSettings(text, LIMITS);
        return 'ok';
    } catch (error) {
        return error.name + ': ' + error.message;
    }
});`,
        [
            'rate-limits:\n  doors:\n    no-such-door: { limit: 5/1m }\n',
            'rate-limits:\n  door: {}\n',
            'rate-limits:\n  doors:\n    send-inquiry: { limit: 5/2m }\n',
            'rate-limits:\n  tenants:\n    c-a: { factor: 0 }\n',
            'rate-limits:\n  doors:\n    send-inquiry: { limit: off, burst: 2 }\n',
            'rate-limits:\n  doors:\n    challenge: { limit: 60/1m }\n    access/grant-role: { key: tenant }\n',
            'rate-limits:\n  default: 300/1m\n',
        ],
    );
    assertEquals(answer, [
        'Misconfigured: rate-limits.doors.no-such-door: the app has no such door',
        'Misconfigured: rate-limits.door: is no key of the rate limit settings',
        'Misconfigured: rate-limits.doors.send-inquiry.limit: is no <count>/<window> with a window of 1s, 1m, 1h, 1d',
        'Misconfigured: rate-limits.tenants.c-a.factor: is no whole number of at least 1',
        'Misconfigured: rate-limits.doors.send-inquiry: is off and has a burst or key',
        'ok',
        'ok',
    ]);
});

// blueprint-test: R16-15.challenge-only-open-doors
Deno.test('a gated door in rate-limits.challenge.doors stops the boot; an open door is taken', async () => {
    const answer = await askApp(
        app,
        `
import { LIMITS } from './src/limits.ts';
import { parseRateSettings, takesChallenge } from './src/shared/rateSettings.ts';
const read = (text) => {
    try {
        return parseRateSettings(text, LIMITS);
    } catch (error) {
        return error.name + ': ' + error.message;
    }
};
const open = read('rate-limits: { challenge: { doors: [unsubscribe] } }');
return {
    gated: read('rate-limits: { challenge: { doors: [list-my-inquiries] } }'),
    unknown: read('rate-limits: { challenge: { doors: [nothing] } }'),
    open: [takesChallenge('unsubscribe', LIMITS, open), takesChallenge('register', LIMITS, open), takesChallenge('send-inquiry', LIMITS, open)],
};`,
    );
    assertEquals(
        answer.gated,
        'Misconfigured: rate-limits.challenge.doors.0: list-my-inquiries needs a token and takes no challenge',
    );
    assertEquals(answer.unknown, 'Misconfigured: rate-limits.challenge.doors.0: the app has no door nothing');
    assertEquals(answer.open, [true, true, false]);
});

// blueprint-test: R16-16.challenge-shape
Deno.test('the challenge of a fixed salt, number and secret matches challenge.json, and its solution passes', async () => {
    const answer = await askApp(
        app,
        `
import { checkSolution, decodeSolution, makeChallenge, saltFor, secretBytes, sha256Hex } from './src/shared/challenge.ts';
const out = [];
for (const c of input.cases) {
    const random = Uint8Array.from(c.saltRandom.match(/../g).map((h) => parseInt(h, 16)));
    const secret = secretBytes(c.secret);
    const made = await makeChallenge(saltFor(c.door, c.expires, random), c.number, c.maxnumber, secret);
    const solution = decodeSolution(c.xChallenge);
    out.push({
        made,
        passes: await checkSolution(solution, c.door, c.expires * 1000 - 1, c.maxnumber, secret),
        expired: await checkSolution(solution, c.door, c.expires * 1000, c.maxnumber, secret),
        otherDoor: await checkSolution(solution, 'other', c.expires * 1000 - 1, c.maxnumber, secret),
        badSignature: await checkSolution({ ...solution, signature: '00' + solution.signature.slice(2) }, c.door, 0, c.maxnumber, secret),
        wrongNumber: await checkSolution({ ...solution, number: solution.number + 1 }, c.door, 0, c.maxnumber + 1, secret),
        overCost: c.number > 0 ? await checkSolution(solution, c.door, 0, c.number - 1, secret) : null,
        id: await sha256Hex(solution.challenge),
    });
}
return out;`,
        CHALLENGES,
    );
    for (const [i, c] of CHALLENGES.cases.entries()) {
        assertEquals(answer[i].made, c.expect, c.name);
        assertEquals(answer[i].passes, c.expires * 1000, c.name);
        assertEquals(
            [answer[i].expired, answer[i].otherDoor, answer[i].badSignature, answer[i].wrongNumber, answer[i].overCost],
            [null, null, null, null, null],
            c.name,
        );
        assertEquals(answer[i].id, c.id, c.name);
    }
});

// blueprint-test: R16-18.replay-map-full
Deno.test('a full map of unexpired ids answers full and keeps the solution unused; an expired id makes room', async () => {
    const answer = await askApp(
        app,
        `
import { UsedChallenges } from './src/shared/challenge.ts';
const used = new UsedChallenges(2);
const steps = [used.use('a', 1000, 0), used.use('a', 1000, 10), used.use('b', 2000, 10), used.use('c', 2000, 20)];
const kept = used.size;
const afterExpiry = used.use('c', 3000, 1500);
const cAgain = used.use('c', 3000, 1600);
return { steps, kept, afterExpiry, cAgain };`,
    );
    assertEquals(answer.steps, ['ok', 'used', 'ok', 'full']);
    assertEquals(answer.kept, 2);
    assertEquals(answer.afterExpiry, 'ok');
    assertEquals(answer.cAgain, 'used');
});

Deno.test('a full map answers 503 BUSY with Retry-After 1 at the door', async () => {
    const answer = await askApp(
        app,
        `
import { challengesBusy } from './src/shared/challenge.ts';
const busy = challengesBusy();
return [busy.name, busy.statusCode, busy.details];`,
    );
    assertEquals(answer, ['SERVICE_UNAVAILABLE', 503, { errorCode: 'BUSY' }]);
    assertStringIncludes(app.get('src/shared/challenge.ts')!, "c.header('Retry-After', '1');");
});

Deno.test('the challenge secret needs 32 bytes as base64 or hex, and a cost below 1000 needs dev mode', async () => {
    const answer = await askApp(
        app,
        `
import { challengeCost, secretBytes } from './src/shared/challenge.ts';
const tryIt = (run) => {
    try {
        return run();
    } catch (error) {
        return error.name + ': ' + error.message;
    }
};
return {
    short: tryIt(() => secretBytes('c2hvcnQ=')),
    unset: tryIt(() => secretBytes(undefined)),
    hex: tryIt(() => secretBytes('00'.repeat(32)).length),
    base64: tryIt(() => secretBytes(btoa('x'.repeat(40))).length),
    costDefault: challengeCost(undefined, false),
    cheapProd: tryIt(() => challengeCost('1', false)),
    cheapDev: challengeCost('1', true),
    tooHigh: tryIt(() => challengeCost('1000001', true)),
};`,
    );
    assertStringIncludes(answer.short, 'CHALLENGE_HMAC_SECRET must hold at least 32 bytes');
    assertStringIncludes(answer.unset, 'CHALLENGE_HMAC_SECRET must be set');
    assertEquals([answer.hex, answer.base64, answer.costDefault, answer.cheapDev], [32, 40, 50000, 1]);
    assertStringIncludes(answer.cheapProd, 'CHALLENGE_COST below 1000 needs DEV_CONSOLE=true');
    assertStringIncludes(answer.tooHigh, 'CHALLENGE_COST must be a whole number from 1 to 1000000');
});

// blueprint-test: R16-14.bad-entry-exits-78
Deno.test('FRAME_ANCESTORS refuses *, a plain http origin, a path, a query and none beside another entry', async () => {
    const answer = await askApp(
        app,
        `
import { frameAncestors } from './src/shared/framing.ts';
return input.map(([text, dev]) => {
    try {
        return frameAncestors(text, dev);
    } catch (error) {
        return error.name;
    }
});`,
        [
            ['*', true],
            ['http://portal.example.test', true],
            ['https://portal.example.test/app', true],
            ['https://portal.example.test?a=1', true],
            ["'none' https://portal.example.test", true],
            ['http://localhost:5173', false],
            ['https://*', true],
            ['https://portal.example.test https://*.shop.example.test:8443 http://localhost:5173', true],
            ["'self'", false],
            ["'none'", false],
            ['', false],
        ],
    );
    assertEquals(answer, [
        'Misconfigured',
        'Misconfigured',
        'Misconfigured',
        'Misconfigured',
        'Misconfigured',
        'Misconfigured',
        'Misconfigured',
        ['https://portal.example.test', 'https://*.shop.example.test:8443', 'http://localhost:5173'],
        ["'self'"],
        null,
        null,
    ]);
});
