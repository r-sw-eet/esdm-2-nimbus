import { assertEquals } from '@std/assert';
import { storesLive } from './v04StoresKit.ts';
import { WITH_FORGET } from './v04W3StoresForget_test.ts';

// R15-74: a personal read takes the newest value per subject, field and record from one row, written with the
// personal event, never the whole chain; personal writes are limited per data subject.

const NOTES = `import * as store from './src/eventstore/store.ts';
import { joinPersonal } from './src/shared/personal.ts';
await boot();
const note = (id, owner, text, preconditions = []) => store.append([{ source: 'https://it', subject: '/note/' + id,
    type: 'notes.note.written', correlationid: 'c', data: { id, owner, text }, caller }], preconditions);
const SPEC = { columns: [['text', 'owner']], customFields: null, key: 'id' };
const texts = async (owner, ids) =>
    Object.fromEntries((await joinPersonal(ids.map((id) => ({ id, owner })), SPEC)).map((r) => [r.id, r.text]));
`;

// blueprint-test: R15-74.newest-row
storesLive('every note of an owner shows its own text, read from the newest row, not the chain', {
    model: WITH_FORGET,
}, async (app) => {
    const got = await app.ask(`${NOTES}
const ann = unique('acc');
const ids = [unique('n'), unique('n'), unique('n')];
for (const [i, id] of ids.entries()) await note(id, ann, 'text ' + i);
const own = await texts(ann, ids);
// A row the read model keys otherwise still gets the subject's newest value.
const [other] = await joinPersonal([{ id: 'elsewhere', owner: ann }], SPEC);
// The read needs only the newest rows: with the chain rows gone the answer stays.
await personalDb\`DELETE FROM personal_events WHERE subject = \${ann}\`;
const withoutChain = await texts(ann, ids);
return { own: ids.map((id) => own[id]), other: other.text, withoutChain: ids.map((id) => withoutChain[id]) };`);
    assertEquals(got, {
        own: ['text 0', 'text 1', 'text 2'],
        other: 'text 2',
        withoutChain: ['text 0', 'text 1', 'text 2'],
    });
});

// blueprint-test: R15-74.forget-newest
storesLive('forget deletes the newest rows of the subject with its chain', { model: WITH_FORGET }, async (app) => {
    const got = await app.ask(`${NOTES}
const [ann, bob] = [unique('acc'), unique('acc')];
const [a, b] = [unique('n'), unique('n')];
for (const id of [ann, bob]) {
    await store.append([{ source: 'https://it', subject: '/account/' + id, type: 'notes.account.registered',
        correlationid: 'c', data: { id, email: id + '@example.test', password: 'p' }, caller }]);
}
await note(a, ann, 'from ann');
await note(b, bob, 'from bob');
const rows = async (who) => (await personalDb\`SELECT count(*)::int AS n FROM personal_newest WHERE subject = \${who}\`)[0].n;
const before = [await rows(ann), await rows(bob)];
await store.append([{ source: 'https://it', subject: '/account/' + ann, type: 'notes.account.account-forgotten',
    correlationid: 'c', data: { id: ann }, caller }]);
return { before, after: [await rows(ann), await rows(bob)], ann: (await texts(ann, [a]))[a], bob: (await texts(bob, [b]))[b] };`);
    // ann: email ('' row), text ('' row and the row of the note); the same for bob.
    assertEquals(got, { before: [3, 3], after: [0, 3], ann: null, bob: 'from bob' });
});

// blueprint-test: R15-74.write-limit
storesLive('personal writes above PERSONAL_WRITES_PER_MIN per data subject are refused with 429', {
    model: WITH_FORGET,
    env: { PERSONAL_WRITES_PER_MIN: '3' },
}, async (app) => {
    const got = await app.ask(`${NOTES}
const [ann, bob] = [unique('acc'), unique('acc')];
const outcome = (owner) => note(unique('n'), owner, 'x').then(() => 'ok', (e) => [e.statusCode ?? e.status, e.details?.errorCode, typeof e.details?.retryAfter]);
const anns = [];
for (let i = 0; i < 4; i++) anns.push(await outcome(ann));
const stored = (await personalDb\`SELECT count(*)::int AS n FROM personal_events WHERE subject = \${ann}\`)[0].n;
return { anns, bob: await outcome(bob), stored };`);
    assertEquals(got, {
        anns: ['ok', 'ok', 'ok', [429, 'PERSONAL_WRITE_LIMIT', 'number']],
        bob: 'ok',
        stored: 3,
    });
});

// blueprint-test: R15-74.abandon-restores
storesLive('a write the event store refuses leaves the newest rows as they were', {
    model: WITH_FORGET,
    targets: ['nimbus-esdb'],
}, async (app) => {
    const got = await app.ask(`${NOTES}
const ann = unique('acc');
const id = unique('n');
await note(id, ann, 'kept');
const lost = await note(id, ann, 'lost', [{ type: 'isSubjectPristine', payload: { subject: '/note/' + id } }])
    .then(() => 'stored', (e) => e.kind ?? e.name);
const [other] = await joinPersonal([{ id: 'elsewhere', owner: ann }], SPEC);
return { lost, own: (await texts(ann, [id]))[id], other: other.text };`);
    assertEquals(got, { lost: 'conflict', own: 'kept', other: 'kept' });
});
