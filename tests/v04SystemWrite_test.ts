// Reactions and the write path in a running app: the 0002 flag gate of policies, process managers and of a command a
// reaction sends (a skip is final, never a failure). The pending files of an upload door belong to the door (R15-49).

import { assert, assertEquals } from '@std/assert';
import { BOTH, live, type Options } from './live.ts';
import { call, postJson, serve } from './v04DoorsKit.ts';
import { systemApp } from './v04SystemKit.ts';

const both = async (example: string, edits: Options['edits'] = [], env: Record<string, string> = {}) => {
    const out: Record<string, Options> = {};
    for (const target of BOTH) {
        out[target] = { targets: [target], files: await systemApp(example, target, edits), env };
    }
    return out;
};

const until = async (holds: () => boolean | Promise<boolean>, what: string, ms = 30_000): Promise<void> => {
    const end = Date.now() + ms;
    while (!(await holds())) {
        if (Date.now() > end) throw new Error(`no ${what} in time`);
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
};

const SHOP = await both('v04-flags');
// The policy no longer reads the flag: only the gate of create-charge does.
const SHOP_DOOR = await both('v04-flags', [{
    file: 'model/shop.esdm.yaml',
    from: 'esdm-extensions.io/when: flags.newPricing = true and event.total > 0',
    to: 'esdm-extensions.io/when: event.total > 0',
}]);

const ASK_CHARGES = `
await boot('api');
const { load } = await import('./src/eventstore/store.ts');
const out = {};
for (const id of input) {
    out[id] = 0;
    for await (const _e of load('/charge/' + id)) out[id]++;
}
return out;`;

for (const target of BOTH) {
    // blueprint-test: R15-51.flag-poll
    live(
        'a policy whose when is false skips the event for good, with one flag-skip line',
        SHOP[target],
        async (app) => {
            for (const on of [true, false]) {
                const api = await serve(app, { FLAGS_NEW_PRICING: String(on) });
                try {
                    const ids = on ? ['on-5', 'on-0'] : ['off-5'];
                    for (const id of ids) {
                        const total = Number(id.split('-')[1]);
                        const placed = await postJson(api.url + '/billing/place-order', { id, total });
                        assertEquals(placed.status, 200, placed.text);
                    }
                    await until(
                        () => api.output().includes('flag-skip charge-with-new-pricing'),
                        'flag-skip line',
                    );
                    if (on) await until(async () => (await app.ask(ASK_CHARGES, ['on-5']))['on-5'] === 1, 'charge');
                    const charges = await app.ask(ASK_CHARGES, ids);
                    assertEquals(charges, on ? { 'on-5': 1, 'on-0': 0 } : { 'off-5': 0 });
                } finally {
                    await api.stop();
                }
            }
        },
    );

    // blueprint-test: R15-51.flag-poll
    live(
        'a command a policy sends meets its door gate: off is a skip, no event, no failure, no halt',
        SHOP_DOOR[target],
        async (app) => {
            const api = await serve(app, { FLAGS_NEW_PRICING: 'false' });
            try {
                const placed = await postJson(api.url + '/billing/place-order', { id: 'o-1', total: 7 });
                assertEquals(placed.status, 200, placed.text);
                await until(() => api.output().includes('flag-skip create-charge'), 'flag-skip line of the command');
                assertEquals(await app.ask(ASK_CHARGES, ['o-1']), { 'o-1': 0 });
                const subscriptions = await call(api.url + '/health/subscriptions');
                const states = subscriptions.body.subscriptions.map((s: { state: string }) => s.state);
                assert(
                    states.length > 0 && states.every((s: string) => s === 'running'),
                    JSON.stringify(subscriptions.body),
                );
                assert(!api.output().includes('refused, the reaction is done'), 'the skip is no refusal');
                // From outside, the same door answers 501 while the flag is off.
                const outside = await postJson(api.url + '/billing/create-charge', { id: 'c-9', amount: 1 });
                assertEquals([outside.status, outside.body.details?.errorCode], [501, 'FLAG_OFF']);
            } finally {
                await api.stop();
            }
        },
    );
}

// The trial process manager of the family example, behind a flag.
const TRIALS = await both('0006-process-manager', [
    {
        file: 'model/trials.esdm.yaml',
        from: 'kind: domain\nname: trials\n',
        to: 'kind: domain\nname: trials\nmetadata:\n  annotations:\n    esdm-extensions.io/flags: trialRules\n',
    },
    {
        file: 'model/trials.esdm.yaml',
        from: '    esdm-extensions.io/lang: feel\nscope:\n  domain: trials\ndeliveryGuarantee: at-least-once',
        to: '    esdm-extensions.io/lang: feel\n    esdm-extensions.io/when: flags.trialRules = true\nscope:\n  domain: trials\ndeliveryGuarantee: at-least-once',
    },
]);

const ASK_MOVES = `
await boot('api');
const { load } = await import('./src/eventstore/store.ts');
const out = [];
for await (const e of load('/account/' + input)) out.push((e.type ?? e.event).split('.').at(-1));
return out;`;

for (const target of BOTH) {
    // blueprint-test: R15-51.flag-poll
    live(
        'a process manager whose when is false skips the event: no state, no timer, no command',
        TRIALS[target],
        async (app) => {
            for (const on of [true, false]) {
                const api = await serve(app, { FLAGS_TRIAL_RULES: String(on) });
                try {
                    const started = await postJson(api.url + '/billing/start-trial', { plan: 'pro', paid: true });
                    assertEquals(started.status, 200, started.text);
                    const id = started.body.id;
                    if (on) {
                        await until(
                            async () => (await app.ask(ASK_MOVES, id)).includes('moved-to-free-plan'),
                            'move',
                            30_000,
                        );
                    } else {
                        await until(() => api.output().includes('flag-skip trial-expiry'), 'flag-skip line');
                        // The timer of 3 s would have fired by now.
                        await new Promise((resolve) => setTimeout(resolve, 5_000));
                        assertEquals(await app.ask(ASK_MOVES, id), ['trial-started']);
                    }
                } finally {
                    await api.stop();
                }
            }
        },
    );
}
