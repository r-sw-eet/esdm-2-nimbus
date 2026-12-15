// The SBOM and its audit (R16-53, R16-54): a build stage of the image writes /app/sbom.cdx.json from deno.lock, and
// `deno task audit` checks it against OSV with the pinned osv-scanner.

import { hooked, type Part05, partList, v06On } from '../parts.ts';

const template = (name: string): string => Deno.readTextFileSync(new URL('../prod/' + name, import.meta.url));

/** The Dockerfile with the stage `sbom` before it and its file copied in before the user drops root. */
export const withSbomStage = (dockerfile: string, app: string, more: readonly string[] = []): string => {
    const from = /^FROM (\S+)$/m.exec(dockerfile)?.[1];
    const cache = /^RUN deno cache --frozen (.+)$/m.exec(dockerfile)?.[1];
    if (from === undefined || cache === undefined || !dockerfile.includes('\nUSER deno\n')) return dockerfile;
    const stage = [
        '# R16-53: the SBOM of exactly the packages of deno.lock, written in a stage of its own.',
        `FROM ${from} AS sbom`,
        'WORKDIR /app',
        'COPY deno.json deno.lock ./',
        'COPY src src',
        'COPY ops/sbom.ts ops/sbom.ts',
        ...more.map((file) => `COPY ${file} ${file}`),
        `ENV SBOM_BASE_IMAGE=${from} SBOM_APP=${app} SBOM_ENTRIES="${cache}"`,
        `RUN deno install --frozen --entrypoint ${cache} && deno task sbom`,
        '',
        '',
    ].join('\n');
    return stage + dockerfile.replace(
        '\nUSER deno\n',
        '\nCOPY --from=sbom /app/sbom.cdx.json /app/sbom.cdx.json\n\nUSER deno\n',
    );
};

const STD_YAML = 'jsr:@std/yaml@^1.1.2';

/** The list of files the app ships outside deno.lock, read by ops/sbom.ts. */
const SHIPPED_FILES = 'ops/sbom-files.json';

/** The waivers every app ships: none, since the app pins the fixed MongoDB driver itself. */
export const WAIVERS = `# Findings deno task audit accepts until the date; each needs an id, a reason and an until date.
waivers: []
`;

/** deno.json with one more import, kept in name order. */
export const withImport = (deno: string, name: string, specifier: string): string => {
    const at = deno.indexOf('"imports": {');
    if (at < 0) return deno;
    const end = deno.indexOf('\n    }', at);
    const lines = deno.slice(deno.indexOf('\n', at) + 1, end).split('\n').map((l) => l.replace(/,$/, ''));
    lines.push(`        "${name}": "${specifier}"`);
    lines.sort((a, b) => a.trim().localeCompare(b.trim()));
    return deno.slice(0, deno.indexOf('\n', at) + 1) + lines.join(',\n') + deno.slice(end);
};

export const sbomPart: Part05 = {
    moduleNames: ['sbom'],
    // R16-53: every app has an SBOM.
    used: () => true,
    filesOnly: true,
    files: () => [
        ['ops/sbom.ts', hooked(template('sbom.ts'), true, v06On())],
        ['ops/audit.ts', template('audit.ts')],
        ['security-waivers.yaml', WAIVERS],
    ],
    packages: () => ({ '@std/yaml': STD_YAML }),
    denoTasks: () => ({
        sbom: 'deno run --no-lock --allow-read --allow-write=sbom.cdx.json --allow-env --allow-run ops/sbom.ts',
        audit: 'deno run --no-lock --allow-read --allow-env --allow-sys=uid,gid --allow-run=docker ops/audit.ts',
    }),
    finish: (model, files) => {
        const dockerfile = files.get('Dockerfile');
        const app = /\$\{COMPOSE_PROJECT_NAME:-([^}]+)\}-app/.exec(files.get('compose.yaml') ?? '')?.[1] ?? 'app';
        // Files the app ships outside deno.lock go into the SBOM as `file` components with their licence.
        const shipped = partList((part) => part.shippedFiles?.(model));
        const more = shipped.length === 0 ? [] : [SHIPPED_FILES];
        const out: [string, string][] = dockerfile === undefined
            ? []
            : [['Dockerfile', withSbomStage(dockerfile, app, more)]];
        if (shipped.length > 0) out.push([SHIPPED_FILES, JSON.stringify(shipped, null, 2) + '\n']);
        // deno.json is written before the part files exist, so the packages hook cannot see ops/audit.ts.
        const deno = files.get('deno.json') ?? '';
        if (deno !== '' && !deno.includes('"@std/yaml"')) {
            out.push(['deno.json', withImport(deno, '@std/yaml', STD_YAML)]);
        }
        return out;
    },
    readme: () =>
        `## SBOM and audit

The image holds \`/app/sbom.cdx.json\` (CycloneDX 1.6): every package of \`deno.lock\` with its purl, version and,
for npm, its licence, and the base image with its digest. \`deno task sbom\` writes the same file here (after
\`deno install\`); \`docker run --rm --entrypoint cat <image> /app/sbom.cdx.json\` reads it from an image.

\`deno task audit\` checks \`sbom.cdx.json\` against OSV with the pinned osv-scanner image. A finding with a CVSS
score of 7.0 or more, or with no score, fails, unless \`security-waivers.yaml\` (or \`--waivers <file>\`) lists its
id with a \`reason\` and an \`until\` date that has not passed. The generated file waives nothing. With \`OSV_OFFLINE_DB=<dir>\` the scanner runs without
network on the database in that folder; \`deno task audit --download\` fills it.`,
};
