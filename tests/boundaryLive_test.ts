import { assertEquals } from '@std/assert';
import { live, type Options, STORE_CALLS } from './live.ts';

// The rule "one user per e-mail" across all users, on the real event stores.

const USERS: Options = { example: '0007-dynamic-consistency-boundary', files: STORE_CALLS };

const USER = `
await boot();
await started();
const register = async (email) => {
    const { status, body } = await post('/identity/register-user', { email, name: 'N' });
    return { status, body };
};
const emailsOf = async () => (await events('accounts.user.registered')).map((e) => e.data.email);
let n = 0;
const rival = async (email) => {
    const id = 'r' + ++n;
    await append('accounts.user.registered', '/user/' + id, { id, email, name: 'R', status: 'active' });
    return async () => await append('accounts.user.removed', '/user/' + id, { id, email, status: 'removed' });
};
`;

// blueprint-test: S3-boundary.guard-reads-only-its-instance
live('the guard of an append sees later events of its own instance only', USERS, async (app) => {
    const got = await app.ask(`import { guard } from './src/write/boundaryStore.ts';
import { plan } from './src/write/boundaries.ts';
import { lostRace } from './src/write/decide.ts';
import { head } from './src/eventstore/store.ts';
${USER}
while (await head() !== 8) await append('test.row.none', '/none/0');
await rival('old@x');
let id = 0;
const guarded = async (email, before) => {
    const event = { source: 'https://it', subject: '/user/g' + ++id, type: 'accounts.user.registered', correlationid: 'c', data: { id: 'g' + id, email, name: 'G', status: 'active' } };
    const at = await head();
    const precondition = await guard(plan([event]), () => {});
    await before();
    try {
        await append(event.type, event.subject, event.data, {}, [precondition]);
        return [at, 'stored'];
    } catch (error) {
        return [at, lostRace(error) ? 'lost race' : String(error)];
    }
};
const own = await guarded('a@x', () => rival('a@x'));
const older = await guarded('old@x', () => {});
const other = await guarded('a1@x', () => rival('b@x'));
const type = await guarded('a2@x', () => append('test.row.a', '/row/1', { email: 'a2@x' }));
return { own, older, other: other[1], type: type[1] };`);
    assertEquals(got, { own: [9, 'lost race'], older: [10, 'stored'], other: 'stored', type: 'stored' });
});

// blueprint-test: S3-boundary.changed-boundary-is-read-again
live('a boundary that changed and still holds lets the command through', USERS, async (app) => {
    const got = await app.ask(`${USER}
let tries = 0;
let inside = false;
onStore({ append: async () => {
    if (inside) return;
    inside = true;
    if (++tries === 1) await (await rival('a@x'))();
    inside = false;
} });
const { status, body } = await register('a@x');
return { status, tries, stored: (await events('accounts.user.registered')).filter((e) => e.subject === '/user/' + body.id).length };`);
    assertEquals(got, { status: 200, tries: 2, stored: 1 });
});

// blueprint-test: R10-11.sixteen-lost-races-name-the-boundary
live('sixteen lost races name the boundary', USERS, async (app) => {
    const got = await app.ask(`${USER}
let tries = 0;
let inside = false;
onStore({ append: async () => {
    if (inside) return;
    inside = true;
    tries++;
    await (await rival('a@x'))();
    inside = false;
} });
const { status, body } = await register('a@x');
return { status, error: body.error, message: body.message, details: body.details, tries, stored: (await events('accounts.user.registered')).filter((e) => !e.subject.startsWith('/user/r')).length };`);
    assertEquals(got, {
        status: 409,
        error: 'CONFLICT',
        message: 'register-user lost 16 concurrent writes on one-user-per-email',
        details: { errorCode: 'CONCURRENT_WRITE', command: 'register-user', boundary: 'one-user-per-email' },
        tries: 16,
        stored: 0,
    });
});
