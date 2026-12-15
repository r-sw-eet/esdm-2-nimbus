// The audit of the SBOM against OSV (blueprint R16-54): `deno task audit [--sbom <file>] [--waivers <file>]
// [--download]`. With OSV_OFFLINE_DB=<dir> the scanner runs without network from the database kept in that folder.

import { parse } from '@std/yaml';

/** The pinned scanner; it reads the CycloneDX file by its `.cdx.json` name. */
export const SCANNER =
    'ghcr.io/google/osv-scanner:v2.3.2@sha256:3f9707926c6741647b30220a6235803d3537adcc473dac789b0f93cc031e2f21';
/** AUDIT_FAIL_CVSS: a finding at or above this CVSS base score fails, and so does one without a score. */
export const AUDIT_FAIL_CVSS = 7.0;

export interface Waiver {
    id: string;
    reason: string;
    until: string;
}

export interface Finding {
    ids: string[];
    package: string;
    version: string;
    score: number | null;
    why?: string;
}

export interface Verdict {
    ok: boolean;
    failed: Finding[];
    waived: Finding[];
    below: Finding[];
}

type Json = Record<string, unknown>;

/** The waivers of `security-waivers.yaml`; an entry without id, reason or a YYYY-MM-DD `until` is refused. */
export const readWaivers = (text: string): Waiver[] => {
    const doc = (parse(text) ?? {}) as Json;
    const list = (doc.waivers ?? []) as Json[];
    if (!Array.isArray(list)) throw new Error('waivers is not a list');
    return list.map((w, i) => {
        const until = w?.until instanceof Date ? w.until.toISOString().slice(0, 10) : String(w?.until ?? '');
        if (typeof w?.id !== 'string' || typeof w?.reason !== 'string' || w.reason.trim() === '') {
            throw new Error(`waiver ${i + 1} needs an id and a reason`);
        }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(until)) throw new Error(`waiver ${w.id} needs until: YYYY-MM-DD`);
        return { id: w.id, reason: w.reason, until };
    });
};

/** Each finding group of the scanner's JSON, judged against the bar and the waivers valid on `today` (YYYY-MM-DD). */
export const judge = (scan: Json, waivers: readonly Waiver[], today: string): Verdict => {
    const verdict: Verdict = { ok: true, failed: [], waived: [], below: [] };
    for (const result of (scan.results ?? []) as Json[]) {
        for (const pkg of (result.packages ?? []) as Json[]) {
            const about = (pkg.package ?? {}) as Json;
            for (const group of (pkg.groups ?? []) as Json[]) {
                const ids = [...new Set([...(group.ids ?? []) as string[], ...(group.aliases ?? []) as string[]])];
                const raw = String(group.max_severity ?? '').trim();
                const score = raw === '' || !Number.isFinite(Number(raw)) ? null : Number(raw);
                const finding: Finding = {
                    ids,
                    package: String(about.name ?? ''),
                    version: String(about.version ?? ''),
                    score,
                };
                if (score !== null && score < AUDIT_FAIL_CVSS) {
                    verdict.below.push(finding);
                    continue;
                }
                const waiver = waivers.find((w) => ids.includes(w.id));
                if (waiver !== undefined && waiver.until >= today) {
                    verdict.waived.push({ ...finding, why: waiver.reason });
                } else {
                    const why = waiver !== undefined
                        ? `waiver expired on ${waiver.until}`
                        : score === null
                        ? 'no score counts as high'
                        : `CVSS ${score}`;
                    verdict.failed.push({ ...finding, why });
                }
            }
        }
    }
    verdict.ok = verdict.failed.length === 0;
    return verdict;
};

/** The docker arguments of one scan; with a database folder the container has no network. */
export const scanArgs = (sbom: string, db: string | null, download: boolean, user: string | null): string[] => {
    const folder = sbom.slice(0, sbom.lastIndexOf('/') + 1) || './';
    const name = sbom.slice(sbom.lastIndexOf('/') + 1);
    return [
        'run',
        '--rm',
        ...(user === null ? [] : ['--user', user]),
        ...(db !== null && !download ? ['--network', 'none'] : []),
        '-v',
        `${folder}:/sbom:ro`,
        ...(db === null
            ? []
            : ['-v', `${db}:/osv-db${download ? '' : ':ro'}`, '-e', 'OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY=/osv-db']),
        SCANNER,
        'scan',
        'source',
        '-L',
        `/sbom/${name}`,
        '--format',
        'json',
        ...(db === null
            ? []
            : download
            ? ['--offline-vulnerabilities', '--download-offline-databases']
            : ['--offline']),
    ];
};

const flag = (args: string[], name: string): string | null => {
    const at = args.indexOf(name);
    return at < 0 ? null : args[at + 1] ?? null;
};

if (import.meta.main) {
    const say = (code: number, body: Json): never => {
        console.log(JSON.stringify(body));
        Deno.exit(code);
    };
    const sbom = await Deno.realPath(flag(Deno.args, '--sbom') ?? 'sbom.cdx.json').catch(() =>
        say(2, { ok: false, error: 'no sbom.cdx.json: run deno task sbom, or copy it from the image' })
    );
    if (!sbom.endsWith('.cdx.json')) say(2, { ok: false, error: 'the SBOM file name must end in .cdx.json' });
    const waiversFile = flag(Deno.args, '--waivers') ?? 'security-waivers.yaml';
    let waivers: Waiver[] = [];
    try {
        waivers = readWaivers(await Deno.readTextFile(waiversFile));
    } catch (e) {
        if (!(e instanceof Deno.errors.NotFound) || flag(Deno.args, '--waivers') !== null) {
            say(2, { ok: false, error: `${waiversFile}: ${(e as Error).message}` });
        }
    }
    const db = Deno.env.get('OSV_OFFLINE_DB') || null;
    const download = Deno.args.includes('--download');
    if (download && db === null) say(2, { ok: false, error: '--download needs OSV_OFFLINE_DB' });
    const uid = Deno.uid();
    const user = uid === null ? null : `${uid}:${Deno.gid()}`;
    const out = await new Deno.Command('docker', {
        args: scanArgs(sbom, db === null ? null : await Deno.realPath(db), download, user),
        stderr: 'inherit',
    }).output();
    // The scanner exits 1 when it found something, 0 when not; anything else is its own failure.
    if (out.code !== 0 && out.code !== 1) say(2, { ok: false, error: `osv-scanner exited ${out.code}` });
    const verdict = judge(
        JSON.parse(new TextDecoder().decode(out.stdout)),
        waivers,
        new Date().toISOString().slice(0, 10),
    );
    say(verdict.ok ? 0 : 1, { ...verdict });
}
