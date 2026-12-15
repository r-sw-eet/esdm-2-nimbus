// The SBOM of the app (R16-53): CycloneDX 1.6 with each package the entry points reach under deno.lock, the rest of
// the lock, and the base image with its digest. A build stage of the image runs it as `deno task sbom`.

export const ENTRY_POINTS = ['src/main.ts', 'src/worker.ts', 'src/ops.ts'];
// @v06 {

/** The files the app ships outside deno.lock (a font), written by the generator. */
export const SHIPPED_FILES = 'ops/sbom-files.json';
// @v06 }

export interface Package {
    kind: 'npm' | 'jsr';
    name: string;
    version: string;
    integrity?: string;
    licence?: string;
}

type Json = Record<string, unknown>;

/** `pkg:npm/%40scope/name@1.0.0`; JSR packages take the type `jsr` the same way. */
export const purlOf = (p: Package): string => `pkg:${p.kind}/${p.name.replace(/^@/, '%40')}@${p.version}`;

/** `@scope/name@1.2.3_peer@4` as name and version; the part after `_` names peer packages only. */
export const splitKey = (key: string): { name: string; version: string } => {
    const at = key.indexOf('@', 1);
    return { name: key.slice(0, at), version: key.slice(at + 1).split('_')[0] };
};

const hex = (bytes: Uint8Array): string => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

/** CycloneDX hashes of a lock integrity: hex SHA-256 (JSR) or `sha512-<base64>` (npm). */
export const hashesOf = (integrity: string | undefined): Json[] => {
    if (integrity === undefined) return [];
    if (/^[0-9a-f]{64}$/.test(integrity)) return [{ alg: 'SHA-256', content: integrity }];
    const sri = /^sha(256|384|512)-([A-Za-z0-9+/=]+)$/.exec(integrity);
    if (sri === null) return [];
    const raw = Uint8Array.from(atob(sri[2]), (c) => c.charCodeAt(0));
    return [{ alg: `SHA-${sri[1]}`, content: hex(raw) }];
};

/** The packages of deno.lock (version 4 or 5): the `jsr` and `npm` maps. */
export const lockPackages = (lock: Json): Package[] => {
    const out: Package[] = [];
    for (const kind of ['jsr', 'npm'] as const) {
        const map = (lock[kind] ?? {}) as Record<string, { integrity?: string }>;
        for (const [key, entry] of Object.entries(map)) {
            out.push({ kind, ...splitKey(key), integrity: entry?.integrity });
        }
    }
    return out;
};

/** The packages `deno info --json` names: npm packages with their folder, JSR packages from their module URLs. */
export const infoPackages = (info: Json): (Package & { localPath?: string })[] => {
    const out: (Package & { localPath?: string })[] = [];
    for (const npm of Object.values((info.npmPackages ?? {}) as Record<string, Json>)) {
        out.push({
            kind: 'npm',
            name: String(npm.name),
            version: String(npm.version),
            localPath: typeof npm.localPath === 'string' ? npm.localPath : undefined,
        });
    }
    for (const module of (info.modules ?? []) as Json[]) {
        const jsr = /^https:\/\/jsr\.io\/(@[^/]+\/[^/]+)\/([^/]+)\//.exec(String(module.specifier ?? ''));
        if (jsr !== null) out.push({ kind: 'jsr', name: jsr[1], version: jsr[2] });
    }
    return out;
};

/** The base image of a `FROM name:tag@sha256:digest` line as one container component. */
export const imageComponent = (from: string): Json => {
    const m = /^([^@\s:]+(?::\d+)?(?:\/[^@\s:]+)*)(?::([^@\s]+))?@sha256:([0-9a-f]{64})$/.exec(from.trim());
    if (m === null) throw new Error(`the base image "${from}" names no digest`);
    const [, name, tag, digest] = m;
    return {
        type: 'container',
        'bom-ref': `pkg:docker/${name}@sha256:${digest}`,
        name,
        version: `sha256:${digest}`,
        purl: `pkg:docker/${name}@sha256%3A${digest}${tag === undefined ? '' : `?tag=${tag}`}`,
        hashes: [{ alg: 'SHA-256', content: digest }],
    };
};

/** The document: reached packages first merged with the lock, one component per package, sorted by purl. */
export const sbomOf = (app: string, from: string, reached: Package[], lock: Package[]): Json => {
    const byPurl = new Map<string, Package>();
    for (const p of [...reached, ...lock]) {
        const purl = purlOf(p);
        const seen = byPurl.get(purl);
        byPurl.set(purl, {
            ...p,
            ...seen,
            integrity: seen?.integrity ?? p.integrity,
            licence: seen?.licence ?? p.licence,
        });
    }
    const components = [...byPurl.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([purl, p]) => {
        const scope = /^(@[^/]+)\/(.+)$/.exec(p.name);
        return {
            type: 'library',
            'bom-ref': purl,
            ...(scope === null ? { name: p.name } : { group: scope[1], name: scope[2] }),
            version: p.version,
            purl,
            ...(hashesOf(p.integrity).length > 0 ? { hashes: hashesOf(p.integrity) } : {}),
            ...(p.licence === undefined ? {} : { licenses: [{ license: { name: p.licence } }] }),
        };
    });
    return {
        bomFormat: 'CycloneDX',
        specVersion: '1.6',
        version: 1,
        metadata: { component: { type: 'application', 'bom-ref': `app:${app}`, name: app } },
        components: [imageComponent(from), ...components],
    };
};

// @v06 {
/** A file the app ships outside deno.lock, as the generator lists it in `ops/sbom-files.json`. */
export interface ShippedFile {
    path: string;
    name: string;
    version: string;
    licence: string;
    sha256: string;
}

/** One CycloneDX `file` component per shipped file, with its hash and licence. */
export const fileComponents = (files: readonly ShippedFile[]): Json[] =>
    files.map((f) => ({
        type: 'file',
        'bom-ref': `file:${f.path}`,
        name: f.name,
        version: f.version,
        hashes: [{ alg: 'SHA-256', content: f.sha256 }],
        licenses: [{ license: { id: f.licence } }],
    }));

// @v06 }
const licenceAt = (folder: string | undefined): string | undefined => {
    if (folder === undefined) return undefined;
    try {
        const pkg = JSON.parse(Deno.readTextFileSync(`${folder}/package.json`));
        const licence = typeof pkg.license === 'string' ? pkg.license : pkg.license?.type;
        return typeof licence === 'string' && licence !== '' ? licence : undefined;
    } catch {
        return undefined;
    }
};

if (import.meta.main) {
    const from = Deno.env.get('SBOM_BASE_IMAGE') ?? '';
    const app = Deno.env.get('SBOM_APP') ?? 'app';
    const reached: Package[] = [];
    const entries = (Deno.env.get('SBOM_ENTRIES') ?? ENTRY_POINTS.join(' ')).split(/\s+/).filter((e) => e !== '');
    for (const entry of entries) {
        const out = await new Deno.Command(Deno.execPath(), { args: ['info', '--json', entry], stderr: 'inherit' })
            .output();
        if (!out.success) Deno.exit(1);
        for (const p of infoPackages(JSON.parse(new TextDecoder().decode(out.stdout)))) {
            reached.push({ kind: p.kind, name: p.name, version: p.version, licence: licenceAt(p.localPath) });
        }
    }
    const lock = lockPackages(JSON.parse(await Deno.readTextFile('deno.lock')));
    const sbom = sbomOf(app, from, reached, lock);
    // @v06 {
    const shipped: ShippedFile[] = await Deno.readTextFile(SHIPPED_FILES).then(JSON.parse, () => []);
    sbom.components = [...(sbom.components as Json[]), ...fileComponents(shipped)];
    // @v06 }
    await Deno.writeTextFile('sbom.cdx.json', JSON.stringify(sbom, null, 2) + '\n');
    console.log(JSON.stringify({ ok: true, components: (sbom.components as unknown[]).length }));
}
