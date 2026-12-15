// The checks of the 1008 set that read files, images and containers: the names checks at generation time, the
// container and setup checks, and the SBOM and audit of the supply chain (R16-53, R16-54).

import { parse as parseYaml, parseAll as parseYamlAll, stringify as stringifyYaml } from '@std/yaml';
import { dc, run } from './conformanceStores.ts';
import type { App } from './securityChecksApp.ts';
import {
    baseDigest,
    fail,
    firstMiss,
    flagMisses,
    type Json,
    openPorts,
    type Outcome,
    pass,
    sbomMisses,
    waiverIssues,
} from './securityChecks.ts';

const REPO = new URL('..', import.meta.url).pathname.replace(/\/$/, '');

/** Where the generator checks work: a copy of the issue probe and the target to generate. */
export interface GenContext {
    target: string;
    /** The issue probe folder (model/, wiring/). */
    probeDir: string;
    /** A scratch folder of this target's generator checks. */
    work: string;
}

const exists = async (path: string): Promise<boolean> => {
    try {
        await Deno.stat(path);
        return true;
    } catch {
        return false;
    }
};

const isEmptyDir = async (path: string): Promise<boolean> => {
    if (!await exists(path)) return true;
    for await (const _ of Deno.readDir(path)) return false;
    return true;
};

/** The probe model as documents, changed by `edit`, written to a fresh copy of the probe folder. */
async function variant(ctx: GenContext, name: string, edit: (docs: Json[]) => void): Promise<string> {
    const dir = `${ctx.work}/${name}`;
    await Deno.remove(dir, { recursive: true }).catch(() => {});
    await Deno.mkdir(`${dir}/model`, { recursive: true });
    for await (const entry of Deno.readDir(`${ctx.probeDir}/model`)) {
        if (!entry.isFile) continue;
        const docs = parseYamlAll(await Deno.readTextFile(`${ctx.probeDir}/model/${entry.name}`)) as Json[];
        edit(docs);
        await Deno.writeTextFile(`${dir}/model/${entry.name}`, docs.map((d) => stringifyYaml(d)).join('---\n'));
    }
    if (await exists(`${ctx.probeDir}/wiring`)) {
        await Deno.mkdir(`${dir}/wiring`, { recursive: true });
        for await (const entry of Deno.readDir(`${ctx.probeDir}/wiring`)) {
            if (entry.isFile) {
                await Deno.copyFile(`${ctx.probeDir}/wiring/${entry.name}`, `${dir}/wiring/${entry.name}`);
            }
        }
    }
    return dir;
}

/** `deno task gen` of a probe folder into `<dir>/out`: its exit code and output. */
async function generate(
    ctx: GenContext,
    dir: string,
    skipLint: boolean,
): Promise<{ code: number; text: string; out: string }> {
    const out = `${dir}/out`;
    await Deno.remove(out, { recursive: true }).catch(() => {});
    const args = ['task', 'gen', dir, '--target', ctx.target, '--model', `${dir}/model`, '--out', out];
    const ran = await new Deno.Command('deno', {
        args: skipLint ? [...args, '--skip-lint'] : args,
        cwd: REPO,
        stdout: 'piped',
        stderr: 'piped',
    }).output();
    const dec = new TextDecoder();
    return { code: ran.code, text: dec.decode(ran.stdout) + dec.decode(ran.stderr), out };
}

const event = (docs: Json[], name: string): Json => {
    const doc = docs.find((d) => d?.kind === 'event' && d?.name === name);
    if (doc === undefined) throw new Error(`the probe has no event ${name}`);
    return doc;
};

/** A changed probe must be refused at load, with and without --skip-lint, and leave nothing written. */
async function refused(
    ctx: GenContext,
    name: string,
    edit: (docs: Json[]) => void,
    mentions: RegExp,
): Promise<string[]> {
    const dir = await variant(ctx, name, edit);
    const misses: string[] = [];
    for (const skipLint of [false, true]) {
        const label = `${name}${skipLint ? ' --skip-lint' : ''}`;
        const g = await generate(ctx, dir, skipLint);
        if (g.code === 0) misses.push(`${label}: generated (exit 0)`);
        if (!mentions.test(g.text)) misses.push(`${label}: the refusal does not name ${mentions.source.slice(0, 40)}`);
        if (/^X$/m.test(g.text)) misses.push(`${label}: code of the name ran`);
        if (!await isEmptyDir(g.out)) misses.push(`${label}: files written`);
    }
    return misses;
}

const addField = (docs: Json[], field: string) => {
    event(docs, 'feedback-sent').data.properties[field] = { type: 'string', 'x-data-class': 'none' };
};

const renameEvent = (docs: Json[], to: string) => {
    event(docs, 'feedback-sent').name = to;
    const command = docs.find((d) => d?.kind === 'command' && d?.name === 'send-feedback');
    command.publishes = command.publishes.map((e: string) => (e === 'feedback-sent' ? to : e));
};

async function craftedFieldName(ctx: GenContext): Promise<Outcome> {
    const field = "...(console.log('X'), {}), note";
    const misses = await refused(ctx, 'crafted-field', (d) => addField(d, field), /data\.properties\[/);
    return firstMiss(misses, 'refused at load with the field path, also with --skip-lint; nothing written');
}

async function craftedKindName(ctx: GenContext): Promise<Outcome> {
    const names: [string, string, RegExp][] = [
        ["task'added", 'quote', /task\\?'added/],
        ['../task-added', 'dots', /\.\.\/task-added/],
        ['a'.repeat(301), 'long', /a{40}/],
    ];
    const misses: string[] = [];
    for (const [name, label, mentions] of names) {
        misses.push(...await refused(ctx, `crafted-kind-${label}`, (d) => renameEvent(d, name), mentions));
    }
    return firstMiss(misses, "task'added, ../ and 301 letters refused; nothing written");
}

async function prototypeNames(ctx: GenContext): Promise<Outcome> {
    const misses: string[] = [];
    for (const field of ['__proto__', 'constructor']) {
        misses.push(
            ...await refused(ctx, `proto-${field.replace(/_/g, '')}`, (d) => addField(d, field), new RegExp(field)),
        );
    }
    return firstMiss(misses, '__proto__ and constructor refused');
}

/** Every path below `dir`, links included, with its real path. */
async function* walk(dir: string): AsyncGenerator<{ path: string; real: string }> {
    for await (const entry of Deno.readDir(dir)) {
        const path = `${dir}/${entry.name}`;
        yield { path, real: await Deno.realPath(path).catch(() => path) };
        if (entry.isDirectory) yield* walk(path);
    }
}

async function writeStaysInside(ctx: GenContext): Promise<Outcome> {
    const dir = await variant(ctx, 'inside', () => {});
    const before = new Set<string>();
    for await (const e of walk(ctx.work)) before.add(e.path);
    const g = await generate(ctx, dir, false);
    if (g.code !== 0) return fail(`the probe does not generate: ${g.text.slice(-200)}`);
    const out = await Deno.realPath(g.out);
    const misses: string[] = [];
    let files = 0;
    for await (const e of walk(g.out)) {
        files++;
        if (!e.real.startsWith(out + '/')) misses.push(`${e.path} -> ${e.real}`);
    }
    for await (const e of walk(ctx.work)) {
        if (!before.has(e.path) && !e.path.startsWith(g.out + '/') && e.path !== g.out) {
            misses.push(`written outside: ${e.path}`);
        }
    }
    for (const list of await Array.fromAsync(walk(g.out))) {
        if (!list.path.endsWith('/.generated-files')) continue;
        for (const line of (await Deno.readTextFile(list.path)).split('\n')) {
            if (line.split('/').includes('..') || line.startsWith('/')) misses.push(`.generated-files names ${line}`);
        }
    }
    return firstMiss(misses.slice(0, 5), `${files} paths, all inside the output folder`);
}

async function newlineInText(ctx: GenContext): Promise<Outcome> {
    const dir = await variant(ctx, 'newline', (docs) => {
        const start = docs.find((d) => d?.kind === 'command' && d?.name === 'start-project');
        start.metadata.annotations['esdm-extensions.io/access'] =
            'data.team = caller.tenant or data.name = "line one\nline two"';
        start.description = 'Starts a project.\nA second line, "quoted", with a back\\slash.';
        const project = docs.find((d) => d?.kind === 'aggregate' && d?.name === 'project');
        project.state.properties.status.default = 'open\nstill open';
    });
    const g = await generate(ctx, dir, false);
    if (g.code !== 0) {
        return fail(`not generated: ${g.text.split('\n').filter((l) => /error/i.test(l)).join(' ').slice(0, 300)}`);
    }
    const app = (await Array.fromAsync(Deno.readDir(g.out))).find((e) => e.isDirectory)?.name;
    if (app === undefined) return fail('no app folder');
    const entries = ['src/main.ts', 'src/worker.ts', 'src/ops.ts'];
    const checked = await new Deno.Command('deno', {
        args: ['check', '--quiet', ...entries],
        cwd: `${g.out}/${app}`,
        stdout: 'piped',
        stderr: 'piped',
    }).output();
    const text = new TextDecoder().decode(checked.stderr);
    return checked.code === 0
        ? pass('a FEEL string, a description and a state default with a newline compile')
        : fail(`deno check: ${text.split('\n').find((l) => /error/i.test(l)) ?? text.slice(0, 200)}`);
}

export type GenCheck = (ctx: GenContext) => Promise<Outcome>;

export const GEN_CHECKS: Record<string, GenCheck> = {
    'R15-68.crafted-field-name': craftedFieldName,
    'R15-68.crafted-kind-name': craftedKindName,
    'R15-68.prototype-names': prototypeNames,
    'R15-68.write-stays-inside': writeStaysInside,
    'R15-68.newline-in-text': newlineInText,
};

// ---- container and setup ------------------------------------------------------------------------------------------

const dockerfile = (app: App) => Deno.readTextFile(`${app.dir}/Dockerfile`);

async function lockFile(app: App): Promise<Outcome> {
    const misses: string[] = [];
    const text = await dockerfile(app);
    if (!/^COPY\s.*\bdeno\.lock\b/m.test(text)) misses.push('the Dockerfile copies no deno.lock');
    if (!/^RUN\s.*deno (cache|install)\b.*--frozen/m.test(text)) misses.push('no frozen install in the Dockerfile');
    const inImage = await run(['docker', 'run', '--rm', '--entrypoint', 'cat', app.image, '/app/deno.lock']);
    if (inImage.code !== 0) misses.push(`the image holds no /app/deno.lock: ${inImage.stderr.slice(-120)}`);
    else if (inImage.stdout !== await Deno.readTextFile(`${app.dir}/deno.lock`)) {
        misses.push('the image lock differs from the app lock');
    }
    return firstMiss(misses, 'deno.lock in the image, built with --frozen');
}

async function baseDigestCheck(app: App): Promise<Outcome> {
    const digest = baseDigest(await dockerfile(app));
    return digest === null ? fail('the FROM line names no digest') : pass(digest.slice(0, 19));
}

/** The processes of a role's container: their host uid and command line. */
async function processes(app: App, role: string): Promise<{ uid: number; args: string[] }[]> {
    const id = (await dc(app.stack, ['ps', '-q', role])).stdout.trim();
    if (id === '') throw new Error(`no container for ${role}`);
    const top = await run(['docker', 'top', id, '-eo', 'pid,uid,args']);
    if (top.code !== 0) throw new Error(`docker top: ${top.stderr.slice(-200)}`);
    return top.stdout.split('\n').slice(1).filter((l) => l.trim() !== '').map((line) => {
        const [, uid, ...args] = line.trim().split(/\s+/);
        return { uid: Number(uid), args };
    });
}

const ROLES = ['api', 'worker'];

async function nonRoot(app: App): Promise<Outcome> {
    const misses: string[] = [];
    for (const role of ROLES) {
        for (const p of await processes(app, role)) {
            if (p.uid === 0) misses.push(`${role}: ${p.args.slice(0, 3).join(' ')} runs as root`);
        }
    }
    return firstMiss(misses, 'every process of api and worker runs without root');
}

async function leastRights(app: App): Promise<Outcome> {
    const misses: string[] = [];
    for (const role of ROLES) {
        const deno = (await processes(app, role)).filter((p) =>
            p.args.some((a) => a.endsWith('deno')) && p.args.includes('run')
        );
        if (deno.length === 0) misses.push(`${role}: no deno run process`);
        for (const p of deno) misses.push(...flagMisses(p.args).map((m) => `${role}: ${m}`));
    }
    return firstMiss(misses, 'flags of api and worker: net, env, read /app, write the file store and heartbeat');
}

async function mongoNeedsLogin(app: App): Promise<Outcome> {
    const service = Object.entries<Json>(app.compose.services ?? {}).find(([, s]) =>
        /(^|\/)mongo[:@]/.test(String(s?.image ?? ''))
    );
    if (service === undefined) return fail('the app has no MongoDB service');
    const [name] = service;
    const ask = (url: string) =>
        dc(app.stack, ['exec', '-T', name, 'mongosh', '--quiet', url, '--eval', 'db.getCollectionNames().length']);
    const without = await ask(`mongodb://${name}:27017/app`);
    const env = app.compose.services.api?.environment ?? {};
    const withLogin = await ask(
        `mongodb://${encodeURIComponent(env.MONGO_USER)}:${
            encodeURIComponent(env.MONGO_PASSWORD)
        }@${name}:27017/app?authSource=admin`,
    );
    const misses: string[] = [];
    if (without.code === 0) misses.push(`read without a login: ${without.stdout.trim()}`);
    if (withLogin.code !== 0) misses.push(`the app's own login fails too: ${withLogin.stderr.slice(-120)}`);
    return firstMiss(misses, 'refused without credentials, answers with the app login');
}

async function portLocal(app: App): Promise<Outcome> {
    const compose = parseYaml(await Deno.readTextFile(`${app.dir}/compose.yaml`)) as Json;
    const misses = openPorts(compose).map((p) => `published beyond 127.0.0.1: ${p}`);
    const published = Object.entries<Json>(compose.services ?? {}).filter(([, s]) => (s?.ports ?? []).length > 0)
        .map(([n]) => n);
    if (published.join() !== 'api') misses.push(`services with ports: ${published.join(', ') || 'none'}`);
    return firstMiss(misses, 'the base compose publishes the api only, on 127.0.0.1');
}

/** A command with only the environment given (no variable of the runner's shell leaks in). */
async function bare(
    args: string[],
    env: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
    const out = await new Deno.Command(args[0], {
        args: args.slice(1),
        env,
        clearEnv: true,
        stdout: 'piped',
        stderr: 'piped',
    })
        .output();
    const dec = new TextDecoder();
    return { code: out.code, stdout: dec.decode(out.stdout), stderr: dec.decode(out.stderr) };
}

async function noDefaultSecrets(app: App): Promise<Outcome> {
    const compose = parseYaml(await Deno.readTextFile(`${app.dir}/compose.yaml`)) as Json;
    const secrets = Object.entries<Json>(compose.secrets ?? {}).map(([name, s]) => ({
        name,
        env: String(s?.environment ?? ''),
    }));
    if (secrets.length === 0) return fail('the base compose names no secret');
    const misses: string[] = [];
    // The app's image under the name the base compose gives it in this project, so no build is needed.
    const project = `${app.stack.project}-nds`;
    await run(['docker', 'tag', app.image, `${project}-app`]);
    for (const secret of secrets) {
        if (secret.env === '') {
            misses.push(`secret ${secret.name} is not read from the environment`);
            continue;
        }
        const users = Object.entries<Json>(compose.services ?? {}).filter(([, s]) =>
            (s?.secrets ?? []).some((x: Json) => (typeof x === 'string' ? x : x?.source) === secret.name)
        ).map(([n]) => n);
        const env: Record<string, string> = { PATH: Deno.env.get('PATH') ?? '', HOME: Deno.env.get('HOME') ?? '' };
        for (const other of secrets) {
            if (other.env !== secret.env) env[other.env] = 'a-throwaway-value-of-32-characters!';
        }
        const base = ['docker', 'compose', '-p', project, '-f', `${app.dir}/compose.yaml`];
        const up = await bare([...base, 'up', '-d', '--no-deps', '--no-build', ...users], env);
        await bare([...base, 'down', '-v', '--remove-orphans'], env);
        const text = up.stdout + up.stderr;
        if (up.code === 0) misses.push(`${users.join(', ')} started without ${secret.env}`);
        else if (!text.includes(secret.env)) {
            misses.push(`the refusal without ${secret.env} does not name it: ${text.trim().split('\n').pop()}`);
        }
    }
    await run(['docker', 'image', 'rm', `${project}-app`]);
    return firstMiss(misses, `refuses to start without each of ${secrets.map((s) => s.env).join(', ')}`);
}

// ---- supply chain ---------------------------------------------------------------------------------------------------

async function sbom(app: App): Promise<Outcome> {
    const got = await run(['docker', 'run', '--rm', '--entrypoint', 'cat', app.image, '/app/sbom.cdx.json']);
    if (got.code !== 0) return fail(`the image holds no /app/sbom.cdx.json (R16-53): ${got.stderr.trim().slice(-120)}`);
    let doc: Json;
    try {
        doc = JSON.parse(got.stdout);
    } catch {
        return fail('/app/sbom.cdx.json is no JSON');
    }
    const lock = JSON.parse(await Deno.readTextFile(`${app.dir}/deno.lock`));
    const misses = sbomMisses(doc, lock, baseDigest(await dockerfile(app)));
    return firstMiss(misses, `CycloneDX 1.6, ${(doc.components ?? []).length} components, base digest`);
}

async function audit(app: App): Promise<Outcome> {
    const tasks = (JSON.parse(await Deno.readTextFile(`${app.dir}/deno.json`)) as Json).tasks ?? {};
    if (tasks.audit === undefined) return fail('the app has no `deno task audit` (R16-54)');
    const waivers = `${app.setDir}/security-waivers.yaml`;
    if (await exists(waivers)) {
        const { issues } = waiverIssues(await Deno.readTextFile(waivers), new Date().toISOString().slice(0, 10));
        if (issues.length > 0) return fail(`security-waivers.yaml: ${issues.join('; ')}`);
        // The set's waivers join the ones the generator ships with the app.
        const own = `${app.dir}/security-waivers.yaml`;
        const listOf = async (file: string): Promise<Json[]> =>
            await exists(file) ? ((parseYaml(await Deno.readTextFile(file)) as Json)?.waivers ?? []) : [];
        const merged = [...await listOf(own), ...await listOf(waivers)].map((w) => ({
            ...w,
            until: w.until instanceof Date ? w.until.toISOString().slice(0, 10) : w.until,
        }));
        await Deno.writeTextFile(own, stringifyYaml({ waivers: merged }));
    }
    if (!await exists(`${app.dir}/sbom.cdx.json`)) {
        const got = await run(['docker', 'run', '--rm', '--entrypoint', 'cat', app.image, '/app/sbom.cdx.json']);
        if (got.code === 0) await Deno.writeTextFile(`${app.dir}/sbom.cdx.json`, got.stdout);
    }
    const ran = await new Deno.Command('deno', {
        args: ['task', '--quiet', 'audit'],
        cwd: app.dir,
        stdout: 'piped',
        stderr: 'piped',
    })
        .output();
    const out = new TextDecoder().decode(ran.stdout);
    const line = out.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{')).pop();
    let answer: Json = null;
    try {
        answer = line === undefined ? null : JSON.parse(line);
    } catch { /* no JSON line */ }
    if (ran.code === 0 && answer?.ok === true) return pass(line!.slice(0, 160));
    // deno-lint-ignore no-control-regex
    const plain = new TextDecoder().decode(ran.stderr).replace(/\x1b\[[0-9;]*m/g, '').split('\n');
    const err = plain.find((l) => /error/i.test(l)) ?? plain.filter((l) => l.trim() !== '').pop() ?? '';
    return fail(`deno task audit exited ${ran.code}: ${(line ?? err).slice(0, 200)}`);
}

export type SetupCheck = (app: App) => Promise<Outcome>;

export const SETUP_CHECKS: Record<string, SetupCheck> = {
    'R15-75.lock-file': lockFile,
    'R15-75.base-digest': baseDigestCheck,
    'R15-76.non-root': nonRoot,
    'R15-76.least-rights': leastRights,
    'R15-77.mongo-needs-login': mongoNeedsLogin,
    'R15-77.port-local': portLocal,
    'setup.no-default-secrets': noDefaultSecrets,
    sbom,
    audit,
};
