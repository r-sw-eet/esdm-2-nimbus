import { assert, assertEquals } from '@std/assert';
import { parse as parseYaml } from '@std/yaml';
import { modelApp } from './family.ts';
import { storesLive } from './v04StoresKit.ts';

// Forget (R15-33) on an app with own sign-in: the account's name, password hash, sessions and tokens go with the
// chains, and a restored backup loses them again at boot.

const SIGN_IN = await Deno.readTextFile(new URL('../examples/v04-sign-in/model/notes.esdm.yaml', import.meta.url));

const FORGET = `---
apiVersion: schema.esdm.io/core/v1
kind: event
name: account-forgotten
scope:
  domain: notes
  boundedContext: accounts
  aggregate: account
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
  required: [id]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: forget-account
scope:
  domain: notes
  boundedContext: accounts
  aggregate: account
metadata:
  annotations:
    esdm-extensions.io/lifecycle: mutate
    esdm-extensions.io/forget: "true"
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
  required: [id]
publishes: [account-forgotten]
`;

export const WITH_FORGET = SIGN_IN.trimEnd() + '\n' + FORGET;

// blueprint-test: R15-33.forget-and-restore
storesLive('forget ends the sign-in account, its sessions and tokens; boot ends them again after a restore', {
    model: WITH_FORGET,
}, async (app) => {
    const got = await app.ask(`import * as store from './src/eventstore/store.ts';
import * as signIn from './src/shared/signInStore.ts';
await boot();
await signIn.prepareSignInStore();
const [ann, bob] = [unique('acc'), unique('acc')];
const account = async (id) => {
    await signIn.reserveAccount(id + '@example.test', { account: id, hash: 'h', tenant: null, actors: ['writer'] });
    await signIn.startSession('s-' + id, 'f-' + id, id, new Date(Date.now() + 60_000));
    await signIn.storeToken('t-' + id, id, 'confirm', new Date(Date.now() + 60_000));
};
for (const id of [ann, bob]) {
    await store.append([{ source: 'https://it', subject: '/account/' + id, type: 'notes.account.registered',
        correlationid: 'c', data: { id, email: id + '@example.test', password: 'p' }, caller }]);
    await account(id);
}
const left = async () => {
    const [row] = await personalDb\`SELECT
        (SELECT count(*)::int FROM sign_in_accounts WHERE account = \${ann}) AS accounts,
        (SELECT count(*)::int FROM sessions WHERE account = \${ann}) AS sessions,
        (SELECT count(*)::int FROM sign_in_tokens WHERE account = \${ann}) AS tokens,
        (SELECT count(*)::int FROM sign_in_accounts WHERE account = \${bob}) AS others\`;
    return { ...row };
};
const before = await left();
await store.append([{ source: 'https://it', subject: '/account/' + ann, type: 'notes.account.account-forgotten',
    correlationid: 'c', data: { id: ann }, caller }]);
const afterForget = await left();
// A backup from before the forget comes back.
await account(ann);
const restored = await left();
await store.prepare();
return { before, afterForget, restored, afterBoot: await left() };`);
    const all = { accounts: 1, sessions: 1, tokens: 1, others: 1 };
    const none = { accounts: 0, sessions: 0, tokens: 0, others: 1 };
    assertEquals(got, { before: all, afterForget: none, restored: all, afterBoot: none });
});

// An account with a picture: the app takes files, so a forgotten id loses its personal files too (0012 section 6).
const AVATAR = `---
apiVersion: schema.esdm.io/core/v1
kind: event
name: avatar-set
scope:
  domain: notes
  boundedContext: accounts
  aggregate: account
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
    avatar: { type: string, x-data-class: none }
  required: [id, avatar]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: set-avatar
scope:
  domain: notes
  boundedContext: accounts
  aggregate: account
metadata:
  annotations:
    esdm-extensions.io/lifecycle: mutate
    esdm-extensions.io/upload-store: local
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
    avatar:
      type: string
      x-data-class: none
      metadata:
        annotations:
          esdm-extensions.io/upload: image
  required: [id, avatar]
publishes: [avatar-set]
`;

// blueprint-test: R15-33.forget-and-restore
storesLive('forget deletes the files of the forgotten id in every tenant, and boot deletes them again', {
    model: WITH_FORGET.trimEnd() + '\n' + AVATAR,
}, async (app) => {
    const got = await app.ask(`import * as store from './src/eventstore/store.ts';
await boot();
const [ann, bob] = [unique('acc'), unique('acc')];
const folder = (tenant, id) => 'files/' + tenant + '/persons/' + id;
const put = async (tenant, id) => {
    await Deno.mkdir(folder(tenant, id), { recursive: true });
    await Deno.writeTextFile(folder(tenant, id) + '/f1', 'x');
};
const left = async () => {
    const out = [];
    for (const [tenant, id] of [['t-1', ann], ['t-2', ann], ['t-1', bob]]) {
        if (await Deno.stat(folder(tenant, id)).then(() => true, () => false)) out.push(tenant + ' ' + (id === ann ? 'ann' : 'bob'));
    }
    return out;
};
for (const id of [ann, bob]) {
    await store.append([{ source: 'https://it', subject: '/account/' + id, type: 'notes.account.registered',
        correlationid: 'c', data: { id, email: id + '@example.test', password: 'p' }, caller }]);
}
for (const [tenant, id] of [['t-1', ann], ['t-2', ann], ['t-1', bob]]) await put(tenant, id);
const before = await left();
await store.append([{ source: 'https://it', subject: '/account/' + ann, type: 'notes.account.account-forgotten',
    correlationid: 'c', data: { id: ann }, caller }]);
const afterForget = await left();
// A backup of the files from before the forget comes back.
await put('t-2', ann);
await store.prepare();
return { before, afterForget, afterBoot: await left() };`);
    assertEquals(got, {
        before: ['t-1 ann', 't-2 ann', 't-1 bob'],
        afterForget: ['t-1 bob'],
        afterBoot: ['t-1 bob'],
    });
});

// blueprint-test: R15-33.forget-and-restore
Deno.test('the worker mounts the file store the api writes, so a forget it completes deletes the files', async () => {
    for (const target of ['nimbus-esdb', 'nimbus-postgres'] as const) {
        const files = await modelApp(WITH_FORGET.trimEnd() + '\n' + AVATAR, target);
        const services = (parseYaml(files.get('compose.yaml')!) as {
            services: Record<string, { volumes?: string[] }>;
        }).services;
        assertEquals(services.worker.volumes, services.api.volumes, target);
        assert(services.worker.volumes?.includes('files-data:/app/files'), target);
    }
});

// blueprint-test: R15-33.forget-and-restore
storesLive('a forget whose outbox row the worker completes deletes the files of the forgotten id', {
    model: WITH_FORGET.trimEnd() + '\n' + AVATAR,
    targets: ['nimbus-esdb'],
}, async (app) => {
    const opened = await app.ask(`import * as store from './src/eventstore/store.ts';
await boot();
const [ann, bob] = [unique('acc'), unique('acc')];
for (const id of [ann, bob]) {
    await store.append([{ source: 'https://it', subject: '/account/' + id, type: 'notes.account.registered',
        correlationid: 'c', data: { id, email: id + '@example.test', password: 'p' }, caller }]);
    await Deno.mkdir('files/t-1/persons/' + id, { recursive: true });
    await Deno.writeTextFile('files/t-1/persons/' + id + '/f1', 'x');
}
// EventSourcingDB is gone while the forget is written: its outbox row stays open for the relay.
const url = Deno.env.get('ESDB_URL');
Deno.env.set('ESDB_URL', 'http://127.0.0.1:9');
const cut = await store.append([{ source: 'https://it', subject: '/account/' + ann,
    type: 'notes.account.account-forgotten', correlationid: 'c', data: { id: ann }, caller }])
    .then(() => 'stored', (e) => e.kind ?? e.name);
Deno.env.set('ESDB_URL', url);
const open = (await personalDb\`SELECT count(*)::int AS n FROM outbox\`)[0].n;
return { ann, bob, cut, open, files: [...Deno.readDirSync('files/t-1/persons')].map((e) => e.name).sort() };`);
    assertEquals([opened.cut, opened.open, opened.files.length], ['unreachable', 1, 2]);
    // The worker's relay takes the row once it is older than the grace.
    await app.run('worker', {}, 12_000);
    const after = await app.ask(`return {
    open: (await personalDb\`SELECT count(*)::int AS n FROM outbox\`)[0].n,
    files: [...Deno.readDirSync('files/t-1/persons')].map((e) => e.name),
};`);
    assertEquals(after, { open: 0, files: [opened.bob] });
});
