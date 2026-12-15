// The pure parts of the 1008 security runner: the check list, the report, the exit code, the 95th percentile, the
// waivers of the audit and the reasons a check is skipped. No docker, no network.

import { parse as parseYaml } from '@std/yaml';

// deno-lint-ignore no-explicit-any
export type Json = any;

/** SECURITY_MAX_CONNECTIONS and SECURITY_CHECK_MS of the blueprint constants (1008 section 1). */
export const SECURITY_MAX_CONNECTIONS = 200;
export const SECURITY_CHECK_MS = 60_000;

export type Probe = 'issue' | 'key' | 'generator';
export const PROBES: readonly Probe[] = ['issue', 'key', 'generator'];

export interface Check {
    id: string;
    group: string;
    rule: string;
    probe: Probe;
    dev: boolean;
    what: string;
}

export interface CheckSet {
    /** The probe folders by probe name, relative to the set folder. */
    probes: Record<string, string>;
    waivers: string | null;
    checks: Check[];
}

export type Status = 'pass' | 'fail' | 'skip';

export interface Outcome {
    status: Status;
    reason: string;
}

export interface Row extends Outcome {
    target: string;
    group: string;
    id: string;
    rule: string;
    ms: number;
}

const text = (value: Json, what: string): string => {
    if (typeof value !== 'string' || value.trim() === '') throw new Error(`${what} is no text`);
    return value;
};

/** checks.yaml as the runner reads it; a check without id, group, rule or a known probe is refused. */
export const parseChecks = (source: string): CheckSet => {
    const doc = parseYaml(source) as Json;
    if (doc === null || typeof doc !== 'object' || !Array.isArray(doc.checks)) {
        throw new Error('checks.yaml has no list `checks`');
    }
    const probes: Record<string, string> = {};
    for (const [name, dir] of Object.entries<Json>(doc.probes ?? {})) probes[name] = text(dir, `probes.${name}`);
    const seen = new Set<string>();
    const checks = doc.checks.map((c: Json, i: number): Check => {
        const id = text(c?.id, `checks[${i}].id`);
        if (seen.has(id)) throw new Error(`check ${id} is listed twice`);
        seen.add(id);
        const probe = String(c.probe ?? '');
        if (!PROBES.includes(probe as Probe)) {
            throw new Error(`check ${id}: probe "${probe}" is not ${PROBES.join(', ')}`);
        }
        if (probe !== 'generator' && probes[probe] === undefined) {
            throw new Error(`check ${id}: probe ${probe} has no folder under probes`);
        }
        return {
            id,
            group: text(c.group, `${id}.group`),
            rule: text(String(c.rule ?? ''), `${id}.rule`),
            probe: probe as Probe,
            dev: c.dev === true,
            what: String(c.what ?? ''),
        };
    });
    return { probes, waivers: typeof doc.waivers === 'string' ? doc.waivers : null, checks };
};

/** `--only a,b`: the checks named, in list order; an unknown name is an error, so a typo never passes. */
export const selectChecks = (checks: Check[], only: string | null): Check[] => {
    if (only === null || only.trim() === '') return checks;
    const names = only.split(',').map((s) => s.trim()).filter((s) => s !== '');
    const unknown = names.filter((n) => !checks.some((c) => c.id === n));
    if (unknown.length > 0) throw new Error(`--only names unknown checks: ${unknown.join(', ')}`);
    return checks.filter((c) => names.includes(c.id));
};

/** Why a check does not run, or null when it runs: attach mode cannot use the dev routes of 1003. */
export const skipReason = (check: Check, mode: 'generate' | 'attach'): string | null => {
    if (mode === 'generate') return null;
    if (check.dev) return 'attach mode: the check needs the test clock or another dev route of 1003';
    if (check.probe === 'generator') return 'attach mode: generation-time checks run in generate mode only';
    return 'attach mode is a stub in this release: only generate mode runs the checks';
};

/** The 95th percentile by the nearest rank: the smallest value with at least 95 percent at or below it. */
export const p95 = (values: readonly number[]): number => {
    if (values.length === 0) throw new Error('p95 of no values');
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.max(0, Math.ceil(0.95 * sorted.length) - 1)];
};

/** Status codes and how often each came. */
export const statusCounts = (statuses: readonly number[]): Record<number, number> =>
    statuses.reduce<Record<number, number>>((acc, s) => ({ ...acc, [s]: (acc[s] ?? 0) + 1 }), {});

/** One line of the output: target, group, id, status and reason, in columns. */
export const reportLine = (row: Row): string =>
    [row.target.padEnd(16), row.group.padEnd(9), row.id.padEnd(32), row.status.padEnd(5), row.reason].join('  ')
        .trimEnd();

/** Exit 0 only when every check passed or was skipped with a reason; no rows at all is a failure too. */
export const exitCode = (rows: readonly Row[]): number =>
    rows.length > 0 && rows.every((r) => r.status === 'pass' || (r.status === 'skip' && r.reason.trim() !== ''))
        ? 0
        : 1;

export const summary = (rows: readonly Row[]): string => {
    const count = (s: Status) => rows.filter((r) => r.status === s).length;
    return `${rows.length} checks: ${count('pass')} passed, ${count('fail')} failed, ${count('skip')} skipped`;
};

/** The JSON report: the same rows as the lines, with the time of each check. */
export const report = (rows: readonly Row[], meta: Record<string, Json>): Json => ({
    ...meta,
    exit: exitCode(rows),
    summary: summary(rows),
    rows: rows.map(({ target, group, id, rule, status, reason, ms }) => ({
        target,
        group,
        id,
        rule,
        status,
        reason,
        ms,
    })),
});

/** A check that threw fails with the error's first line; a check never passes by accident. */
export const thrown = (error: unknown): Outcome => ({
    status: 'fail',
    reason: (error instanceof Error ? error.message : String(error)).split('\n')[0].slice(0, 300),
});

export const pass = (reason = ''): Outcome => ({ status: 'pass', reason });
export const fail = (reason: string): Outcome => ({ status: 'fail', reason });
export const skip = (reason: string): Outcome => ({ status: 'skip', reason });

/** The first failed condition of a list, or a pass with the given reason. */
export const firstMiss = (misses: readonly string[], passReason = ''): Outcome =>
    misses.length === 0 ? pass(passReason) : fail(misses.join('; '));

/**
 * A check that ran clean can still fail: a 500 anywhere, or a log line at CRITICAL or above while it ran
 * (1008 section 2).
 */
export const judged = (outcome: Outcome, five: readonly string[], critical: readonly string[]): Outcome => {
    if (outcome.status === 'skip') return outcome;
    const misses: string[] = [];
    if (five.length > 0) misses.push(`500 on ${[...new Set(five)].slice(0, 3).join(', ')}`);
    if (critical.length > 0) misses.push(`CRITICAL in the log: ${critical[0].slice(0, 160)}`);
    if (misses.length === 0) return outcome;
    return fail([...(outcome.status === 'fail' ? [outcome.reason] : []), ...misses].join('; '));
};

/** The log lines at CRITICAL or above, in the pretty and the JSON format of the app's logger. */
export const criticalLines = (logs: string): string[] =>
    logs.split('\n').filter((line) =>
        /\b(CRITICAL|FATAL)\b/.test(line) || /"level"\s*:\s*"(critical|fatal)"/i.test(line)
    );

// ---- the waivers of the audit (1008 section 4, R16-54) ----------------------------------------------------

export interface Waiver {
    id: string;
    reason: string;
    until: string;
}

/** The waivers of `security-waivers.yaml` and what is wrong with them; an expired one is an issue (R16-54). */
export const waiverIssues = (source: string, today: string): { waivers: Waiver[]; issues: string[] } => {
    const doc = parseYaml(source) as Json;
    const list = doc?.waivers ?? [];
    if (!Array.isArray(list)) return { waivers: [], issues: ['waivers is no list'] };
    const issues: string[] = [];
    const waivers: Waiver[] = [];
    for (const [i, w] of list.entries()) {
        const id = typeof w?.id === 'string' ? w.id : '';
        const until = w?.until instanceof Date ? w.until.toISOString().slice(0, 10) : String(w?.until ?? '');
        const name = id === '' ? `waivers[${i}]` : id;
        if (id === '') issues.push(`${name}: no id`);
        if (typeof w?.reason !== 'string' || w.reason.trim() === '') issues.push(`${name}: no reason`);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(until)) issues.push(`${name}: until is no date (YYYY-MM-DD)`);
        else if (until < today) issues.push(`${name}: expired on ${until}`);
        waivers.push({ id, reason: String(w?.reason ?? ''), until });
    }
    return { waivers, issues };
};

// ---- the SBOM (R16-53) --------------------------------------------------------------------------------------

/** The packages of a deno.lock (version 4 or 5): `jsr:` and `npm:` names with their versions. */
export const lockPackages = (lock: Json): string[] => [
    ...Object.keys(lock?.jsr ?? {}).map((k) => `jsr:${k}`),
    ...Object.keys(lock?.npm ?? {}).map((k) => `npm:${k}`),
];

/** `@scope/name@1.2.3` (or `name@1.2.3_peer`) as name and version. */
const splitPackage = (key: string): { name: string; version: string } => {
    const m = /^(@?[^@]+)@([^_]*)/.exec(key);
    return m === null ? { name: key, version: '' } : { name: m[1], version: m[2] };
};

/** What is missing from an SBOM against R16-53: CycloneDX 1.6, one component per lock package, the base image. */
export const sbomMisses = (sbom: Json, lock: Json, baseDigest: string | null): string[] => {
    const misses: string[] = [];
    if (sbom?.bomFormat !== 'CycloneDX') misses.push(`bomFormat ${JSON.stringify(sbom?.bomFormat)}, not CycloneDX`);
    if (sbom?.specVersion !== '1.6') misses.push(`specVersion ${JSON.stringify(sbom?.specVersion)}, not "1.6"`);
    const components: Json[] = Array.isArray(sbom?.components) ? sbom.components : [];
    const has = (kind: 'jsr' | 'npm', name: string, version: string): boolean =>
        components.some((c) => {
            const purl = decodeURIComponent(String(c?.purl ?? ''));
            const named = c?.name === name || purl.includes(`/${name}@`);
            return named && String(c?.version ?? '') === version && (purl === '' || purl.startsWith(`pkg:${kind}/`));
        });
    const missing = lockPackages(lock).filter((key) => {
        const [kind, rest] = [key.slice(0, 3) as 'jsr' | 'npm', key.slice(4)];
        const { name, version } = splitPackage(rest);
        return !has(kind, name, version);
    });
    if (missing.length > 0) {
        misses.push(`${missing.length} lock packages without a component (${missing.slice(0, 3).join(', ')})`);
    }
    if (baseDigest === null) misses.push('the Dockerfile names no base image digest');
    else {
        const image = components.find((c) =>
            c?.type === 'container' &&
            (String(c?.version ?? '').includes(baseDigest) ||
                (c?.hashes ?? []).some((h: Json) => baseDigest.endsWith(String(h?.content ?? '\u0000'))) ||
                String(c?.purl ?? '').includes(baseDigest.replace(':', '%3A')) ||
                String(c?.purl ?? '').includes(baseDigest))
        );
        if (image === undefined) misses.push(`no container component carries the base digest ${baseDigest}`);
    }
    return misses;
};

/** The digest of the first FROM line of a Dockerfile (`sha256:...`), or null. */
export const baseDigest = (dockerfile: string): string | null => {
    const from = dockerfile.split('\n').find((l) => /^\s*FROM\s/i.test(l));
    return /@(sha256:[0-9a-f]{64})/.exec(from ?? '')?.[1] ?? null;
};

// ---- the runtime flags of the app process (R15-76) ----------------------------------------------------------

/** The paths each process of the app may write; nothing else (R15-76). */
export const ALLOWED_WRITE = ['/app/files', '/tmp/esdm-worker.alive'];
/** Further rights a named dependency needs (`--allow-sys=osRelease` for the database driver's handshake). */
const ALLOWED_FLAG = /^--allow-(net|env)$|^--allow-read=|^--allow-write=|^--allow-sys=osRelease$/;

/** What in a Deno command line grants more than R15-76 lists. */
export const flagMisses = (argv: readonly string[]): string[] => {
    const misses: string[] = [];
    for (const arg of argv) {
        if (arg === '-A' || arg === '--allow-all' || arg.startsWith('--allow-all')) misses.push(`${arg} grants all`);
        else if (arg.startsWith('--allow-') && !ALLOWED_FLAG.test(arg)) misses.push(`${arg} is not in R15-76`);
        else if (arg === '--allow-read' || arg === '--allow-write') misses.push(`${arg} has no path list`);
        if (arg.startsWith('--allow-write=')) {
            const extra = arg.slice('--allow-write='.length).split(',').filter((p) => !ALLOWED_WRITE.includes(p));
            if (extra.length > 0) misses.push(`writes ${extra.join(', ')} outside the file store`);
        }
        if (arg.startsWith('--allow-read=')) {
            const extra = arg.slice('--allow-read='.length).split(',').filter((p) =>
                !(p === '/app' || p.startsWith('/app/') || ALLOWED_WRITE.includes(p))
            );
            if (extra.length > 0) misses.push(`reads ${extra.join(', ')} outside /app`);
        }
    }
    if (!argv.includes('run')) misses.push('no `deno run` in the command line');
    return misses;
};

/** The ports a compose service publishes on a host address other than 127.0.0.1 (R15-77). */
export const openPorts = (compose: Json): string[] =>
    Object.entries<Json>(compose?.services ?? {}).flatMap(([name, service]) =>
        (service?.ports ?? []).flatMap((p: Json) => {
            const host = typeof p === 'object' ? String(p?.host_ip ?? '') : String(p).split(':').slice(0, -2).join(':');
            return host === '127.0.0.1' ? [] : [`${name}: ${typeof p === 'object' ? JSON.stringify(p) : p}`];
        })
    );
