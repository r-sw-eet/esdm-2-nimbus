import { assert, assertEquals } from '@std/assert';
import { modelApp } from './family.ts';
import { CATALOG } from './v04ReadsKit.ts';
import { DATA_CLASSES, PLAIN, storesLive } from './v04StoresKit.ts';

// The PostgreSQL of the compose stack: there whenever the app needs it, with a password of its own, and the app runs
// under a role that is no superuser. On the PostgreSQL target a second role owns the schema (R15-35).

const SIGN_IN = await Deno.readTextFile(new URL('../examples/v04-sign-in/model/notes.esdm.yaml', import.meta.url));

/** The service `personal` of compose.yaml, up to the next service. */
const personalService = (compose: string): string | null =>
    /\n {2}personal:\n([\s\S]*?)\n {2}eventstore:/.exec(compose)?.[1] ?? null;

// blueprint-test: R15-35.no-delete-on-eventstore
Deno.test('the EventSourcingDB stack has its PostgreSQL for data classes, custom fields and own sign-in', async () => {
    for (const [name, model] of [['data classes', DATA_CLASSES], ['custom fields', CATALOG], ['sign-in', SIGN_IN]]) {
        const files = await modelApp(model, 'nimbus-esdb');
        const compose = files.get('compose.yaml')!;
        const service = personalService(compose);
        assert(service !== null, name + ': no service personal');
        assert(!service.includes('ESDB_API_TOKEN') && !service.includes('POSTGRES_USER'), name + ': ' + service);
        assert(service.includes('POSTGRES_PASSWORD: "${PG_PASSWORD:-}"'), name);
        assert(service.includes('- ./postgres/app-role.sh:/docker-entrypoint-initdb.d/app-role.sh:ro'), name);
        assert(compose.includes('PG_URL: "postgres://app:${PG_PASSWORD:-}@personal:5432/app"'), name);
        assert(files.has('postgres/app-role.sh'), name);
        // Compose refuses to start without the password, and the header names it.
        assert(service.includes('secrets: [personal]'), name);
        assert(compose.includes('  personal:\n    environment: PG_PASSWORD\n'), name);
        assert(compose.includes('with ESDB_API_TOKEN, PG_PASSWORD and MONGO_PASSWORD in the environment'), name);
        const local = files.get('compose.override.yaml')!;
        assert(local.includes('  personal:\n    secrets: !reset []\n'), name);
    }
    const plain = await modelApp(PLAIN, 'nimbus-esdb');
    assertEquals(personalService(plain.get('compose.yaml')!), null);
    assertEquals(plain.has('postgres/app-role.sh'), false);
    assert(plain.get('compose.yaml')!.includes('with ESDB_API_TOKEN and MONGO_PASSWORD in the environment'));
    for (const model of [PLAIN, DATA_CLASSES]) {
        const files = await modelApp(model, 'nimbus-postgres');
        const compose = files.get('compose.yaml')!;
        assert(!compose.includes('POSTGRES_USER') && compose.includes('app-role.sh'));
        assert(files.get('postgres/app-role.sh')!.includes('CREATE ROLE :"owner"'));
        // R15-76: migrate runs with the rights of the image, never -A.
        assert(compose.includes('"src/ops.ts", "migrate"]') && !compose.includes('"-A"'));
        assert(compose.includes('POSTGRES_URL: "postgres://owner:${POSTGRES_OWNER_PASSWORD:-}@eventstore:5432/app"'));
        assert(compose.includes('      migrate:\n        condition: service_completed_successfully'));
        assert(compose.includes('  owner:\n    environment: POSTGRES_OWNER_PASSWORD\n'));
        assert(
            compose.includes('with POSTGRES_PASSWORD, POSTGRES_OWNER_PASSWORD and MONGO_PASSWORD in the environment'),
        );
    }
});

/** The statements of the script with its psql variables in place, as psql sends them. */
const roleStatements = (script: string, vars: Record<string, string>): string[] => {
    const sql = /<<'SQL'\n([\s\S]*?)\nSQL\n/.exec(script)![1];
    return sql.replace(/:"(\w+)"/g, (_, v) => '"' + vars[v].replaceAll('"', '""') + '"')
        .replace(/:'(\w+)'/g, (_, v) => "'" + vars[v].replaceAll("'", "''") + "'")
        .split(';\n').map((s) => s.trim().replace(/;$/, '')).filter((s) => s !== '');
};

// blueprint-test: R15-35.no-delete-on-eventstore
storesLive('the app role of the compose script can neither delete history nor grant itself the right', {
    model: SIGN_IN,
    targets: ['nimbus-postgres'],
}, async (app) => {
    const script = app.files.get('postgres/app-role.sh')!;
    assertEquals((await new Deno.Command('sh', { args: ['-n', '-c', script] }).output()).code, 0);
    const db = new URL(app.env.POSTGRES_URL).pathname.slice(1);
    const tag = crypto.randomUUID().slice(0, 8);
    const [owner, role] = ['it_owner_' + tag, 'it_app_' + tag];
    // The superuser keeps its password here: the shared test server is not the app's own.
    const statements = roleStatements(script, { owner, owner_password: 'opw', role, password: 'pw', db });
    const got = await app.ask(
        `import postgres from 'postgres';
const admin = personalDb;
for (const statement of input.statements) await admin.unsafe(statement);
const as = (user, password) => {
    const url = new URL(Deno.env.get('POSTGRES_URL'));
    url.username = user;
    url.password = password;
    return url.href;
};
// The migrate step, as compose runs it: the owner's credentials, the app's role named.
Deno.env.set('POSTGRES_URL', as(input.owner, 'opw'));
const store = await import('./src/eventstore/store.ts');
const { migrateSchema } = await import('./src/eventstore/db.ts');
store.connect();
const migrated = await migrateSchema(input.role);
await store.close();
Deno.env.set('POSTGRES_URL', as(input.role, 'pw'));
store.connect();
await store.prepare();
const id = unique('acc');
await store.append([{ source: 'https://it', subject: '/account/' + id, type: 'notes.account.registered', correlationid: 'c',
    data: { id, email: 'a@example.test', password: 'p' }, caller }]);
const own = postgres(as(input.role, 'pw'), { max: 1, onnotice: () => {} });
const tried = async (statement) => await own.unsafe(statement).then(() => 'done', (e) => e.code);
const [{ tableOwner, superuser }] = await own\`SELECT tableowner AS "tableOwner", (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser
    FROM pg_tables WHERE tablename = 'eventstore'\`;
const answer = {
    migrated,
    tableOwner: tableOwner === input.owner,
    superuser,
    deleteEvents: await tried('DELETE FROM eventstore'),
    updateEvents: await tried("UPDATE eventstore SET source = 'x'"),
    truncate: await tried('TRUNCATE eventstore'),
    // A GRANT without the right only warns: what counts is that the DELETE stays refused after it.
    grantDelete: [await tried('GRANT DELETE ON eventstore TO CURRENT_USER'), await tried('DELETE FROM eventstore')],
    mayDelete: (await own\`SELECT has_table_privilege('eventstore', 'DELETE') AS may\`)[0].may,
    alterTable: await tried('ALTER TABLE eventstore OWNER TO CURRENT_USER'),
    dropTable: await tried('DROP TABLE eventstore'),
    becomeSuperuser: await tried('ALTER ROLE CURRENT_USER SUPERUSER'),
    deletePersonal: await tried('DELETE FROM personal_events'),
    events: (await own\`SELECT count(*)::int AS n FROM eventstore\`)[0].n,
};
await own.end();
await store.close();
await admin.unsafe(\`ALTER DATABASE "\${input.db}" OWNER TO CURRENT_USER\`);
for (const name of [input.role, input.owner]) {
    await admin.unsafe(\`REASSIGN OWNED BY \${name} TO CURRENT_USER\`);
    await admin.unsafe(\`DROP OWNED BY \${name}\`);
    await admin.unsafe(\`DROP ROLE \${name}\`);
}
return answer;`,
        { statements, owner, role, db },
    );
    assertEquals(got, {
        migrated: { owner, appRole: role },
        tableOwner: true,
        superuser: false,
        deleteEvents: '42501',
        updateEvents: '42501',
        truncate: '42501',
        grantDelete: ['done', '42501'],
        mayDelete: false,
        alterTable: '42501',
        dropTable: '42501',
        becomeSuperuser: '42501',
        deletePersonal: 'done',
        events: 1,
    });
});
