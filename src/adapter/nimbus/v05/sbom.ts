// The SBOM and its audit (R16-53, R16-54): a build stage of the image writes /app/sbom.cdx.json from deno.lock, and
// `deno task audit` checks it against OSV with the pinned osv-scanner.

import type { Part05 } from '../parts.ts';

const template = (name: string): string => Deno.readTextFileSync(new URL('../prod/' + name, import.meta.url));

/** The Dockerfile with the stage `sbom` before it and its file copied in before the user drops root. */
export const withSbomStage = (dockerfile: string, app: string): string => {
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

/** The store library pins its MongoDB driver exactly, so the app cannot take the fixed driver yet. */
export const DRIVER_WAIVERS = `# Findings deno task audit accepts until the date; each needs a reason.
waivers:
  - id: GHSA-77w5-j825-v4qm
    reason: >-
      mongodb 7.1.1 comes pinned by @nimbus-cqrs/mongodb 2.5.0, its newest release; the fix is mongodb 7.8.0.
      Drop this once the library takes 7.8.0 or later.
    until: 2027-03-15
  - id: GHSA-qmhq-mh7j-xr7c
    reason: >-
      Same pinned driver. The generated compose files connect with mongodb:// to the app's own store, not with
      mongodb+srv://, so the SRV redirect does not apply there. Drop this with the one above.
    until: 2027-03-15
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
        ['ops/sbom.ts', template('sbom.ts')],
        ['ops/audit.ts', template('audit.ts')],
        ['security-waivers.yaml', DRIVER_WAIVERS],
    ],
    packages: () => ({ '@std/yaml': STD_YAML }),
    denoTasks: () => ({
        sbom: 'deno run --no-lock --allow-read --allow-write=sbom.cdx.json --allow-env --allow-run ops/sbom.ts',
        audit: 'deno run --no-lock --allow-read --allow-env --allow-sys=uid,gid --allow-run=docker ops/audit.ts',
    }),
    finish: (_model, files) => {
        const dockerfile = files.get('Dockerfile');
        const app = /\$\{COMPOSE_PROJECT_NAME:-([^}]+)\}-app/.exec(files.get('compose.yaml') ?? '')?.[1] ?? 'app';
        const out: [string, string][] = dockerfile === undefined
            ? []
            : [['Dockerfile', withSbomStage(dockerfile, app)]];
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
id with a \`reason\` and an \`until\` date that has not passed. The generated file waives the two findings of the
MongoDB driver that the store library pins; it names why and until when. With \`OSV_OFFLINE_DB=<dir>\` the scanner runs without
network on the database in that folder; \`deno task audit --download\` fills it.`,
};
