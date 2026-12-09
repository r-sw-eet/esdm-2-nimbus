// The real stores of the tests. `deno task test` starts them (scripts/stores.sh) and names them in the environment.

const needed = (name: string): string => {
    const value = Deno.env.get(name);
    if (value === undefined || value === '') throw new Error(`${name} is not set: run the tests with deno task test`);
    return value;
};

/** The full tier is asked for with `deno task test --full`; without it those tests are skipped. */
export const FULL = Deno.env.get('ESDM_TEST_TIER') === 'full';

const unique = (): string => 'it_' + crypto.randomUUID().replaceAll('-', '').slice(0, 12);

/** A PostgreSQL database of its own for one test. */
export const freshDatabase = async (): Promise<string> => {
    const { default: postgres } = await import('postgres');
    const url = new URL(needed('ESDM_IT_POSTGRES_URL'));
    const sql = postgres(url.href, { max: 1, onnotice: () => {} });
    const name = unique();
    await sql.unsafe(`CREATE DATABASE ${name}`);
    await sql.end();
    url.pathname = '/' + name;
    return url.href;
};

/** Drops the databases of one test, so the stores do not fill up over a run. */
export const dropDatabases = async (env: Record<string, string>): Promise<void> => {
    const { MongoClient } = await import('mongodb');
    const client = new MongoClient(env.MONGO_URL, { serverSelectionTimeoutMS: 5000 });
    await client.db(env.MONGO_DB).dropDatabase().finally(() => client.close());
    if (env.POSTGRES_URL === undefined) return;
    const { default: postgres } = await import('postgres');
    const sql = postgres(needed('ESDM_IT_POSTGRES_URL'), { max: 1, onnotice: () => {} });
    await sql.unsafe(`DROP DATABASE IF EXISTS ${new URL(env.POSTGRES_URL).pathname.slice(1)} WITH (FORCE)`);
    await sql.end();
};

export const stores = {
    /** A MongoDB database of its own. */
    mongo: (): Record<string, string> => ({ MONGO_URL: needed('ESDM_IT_MONGO_URL'), MONGO_DB: unique() }),
    /** The EventSourcingDB all tests share. */
    esdb: (): Record<string, string> => ({
        ESDB_URL: needed('ESDM_IT_ESDB_URL'),
        ESDB_API_TOKEN: needed('ESDM_IT_ESDB_TOKEN'),
    }),
    postgres: async (): Promise<Record<string, string>> => ({ POSTGRES_URL: await freshDatabase() }),
};

const docker = async (...args: string[]): Promise<string> => {
    const out = await new Deno.Command('docker', { args, stdout: 'piped', stderr: 'piped' }).output();
    if (!out.success) throw new Error(`docker ${args[0]}: ${new TextDecoder().decode(out.stderr)}`);
    return new TextDecoder().decode(out.stdout).trim();
};

/** An empty EventSourcingDB in a container of its own; its first event has the id 0. */
export const freshEventSourcingDb = async (): Promise<{ env: Record<string, string>; remove: () => Promise<void> }> => {
    const name = `${Deno.env.get('ESDM_IT_PREFIX') ?? 'esdm-nimbus-it'}-esdb-${unique()}`;
    const token = needed('ESDM_IT_ESDB_TOKEN');
    const image = ['thenativeweb/eventsourcingdb:1.3.0', 'run', `--api-token=${token}`, '--data-directory-temporary'];
    const flags = ['--http-enabled', '--https-enabled=false'];
    await docker('run', '-d', '--rm', '--name', name, '-p', '127.0.0.1::3000', '--tmpfs', '/tmp', ...image, ...flags);
    const remove = async () => void await docker('rm', '-f', '-v', name).catch(() => {});
    try {
        const url = 'http://' + (await docker('port', name, '3000/tcp')).split('\n')[0];
        for (let tries = 0;; tries++) {
            const ready = await fetch(url + '/api/v2/system/ping').then(
                async (r) => (await r.body?.cancel(), r.ok),
                () => false,
            );
            if (ready) return { env: { ESDB_URL: url, ESDB_API_TOKEN: token }, remove };
            if (tries > 400) throw new Error(`${name} gives no answer`);
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
    } catch (error) {
        await remove();
        throw error;
    }
};

/** The seeds of a random test: 1 to `count`, or the one of ESDM_TEST_SEED to run a failure again. */
export const seedsOf = (count: number): number[] => {
    const one = Deno.env.get('ESDM_TEST_SEED');
    return one === undefined ? Array.from({ length: count }, (_, i) => i + 1) : [Number(one)];
};
