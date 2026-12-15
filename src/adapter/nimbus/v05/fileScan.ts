// Safe downloads and the upload scan (R16-50 to R16-52), in every app with an upload field: the download headers
// always, the clamd scan when the deployment sets UPLOAD_SCAN.

import type { Model } from '../../../model/types.ts';
import { hasUploads } from '../doorEmitter.ts';
import type { EnvEntry, Part05 } from '../parts.ts';

/**
 * R16-1: the field checks come before the scan. A door without field rules leaves `required` and the types to the
 * router, after the files are stored, so each UploadSpec of a door shell gets the command's input schema to check first.
 */
export const withInputChecks = (files: ReadonlyMap<string, string>): [string, string][] => {
    const out: [string, string][] = [];
    for (const [path, text] of files) {
        if (!/^src\/write\/.+\/http\.ts$/.test(path) || !text.includes(': UploadSpec = {')) continue;
        let next = text;
        for (const spec of text.matchAll(/^const ([A-Z0-9_]+)_UPLOADS: UploadSpec = \{\n((?: {4}.*\n)*)\};$/gm)) {
            const imported = new RegExp(
                `^import \\{\\n((?: {4}[A-Za-z0-9_]+,\\n)*? {4}${
                    spec[1]
                }_COMMAND_TYPE,\\n {4}(\\w+)Command,\\n)\\} from '([^']+)';$`,
                'm',
            ).exec(next);
            if (imported === null) continue;
            const schema = imported[2][0].toLowerCase() + imported[2].slice(1) + 'InputSchema';
            const module = new URL(imported[3], `file:///${path}`).pathname.slice(1);
            if (!(files.get(module) ?? '').includes(`export const ${schema} =`)) continue;
            next = next.replace(imported[0], () => `import {\n${imported[1]}    ${schema},\n} from '${imported[3]}';`)
                .replace(
                    spec[0],
                    () => `const ${spec[1]}_UPLOADS: UploadSpec = {\n${spec[2]}    input: ${schema},\n};`,
                );
        }
        if (next !== text) out.push([path, next]);
    }
    return out;
};

const SETUP = "import { setupUploads } from './shared/fileScan.ts';";
const HEALTH = "import { uploadsHealth } from './shared/fileScan.ts';";

const README = `## Downloads and the upload scan

- \`GET /files/<id>\` answers with \`Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; sandbox\` and
  \`nosniff\`. Only PNG, JPEG, GIF and WebP show in place; every other file comes as an attachment named
  \`<file id>.<ext>\`. \`FILES_CORP=cross-origin\` lets pages of other origins embed public files; private files stay
  same-origin.
- \`UPLOAD_SCAN=clamd://<host>:<port>\` (or \`unix:///<path>\`) sends each uploaded file to clamd before it is stored.
  An infected file is 422 FILE_INFECTED. A scanner that fails or answers too late is 503 SCAN_UNAVAILABLE, or with
  \`UPLOAD_SCAN_FAIL=open\` the file is kept unscanned and a warning logged. \`/health\` shows \`uploads: degraded\`
  until the scanner answers a ping. Keep clamd on an internal network: its protocol has no authentication, and its
  \`StreamMaxLength\` must be above the largest \`upload-max\` of the model.`;

export const fileScanPart: Part05 = {
    moduleNames: ['fileScan'],
    used: (model: Model) => hasUploads(model),
    runtime: () => [['fileScan.ts', 'src/shared/fileScan.ts']],
    install: () => ({
        imports: [SETUP],
        lines: [
            '// R16-50 to R16-52: download headers, and the upload scan when UPLOAD_SCAN is set.',
            'setupUploads();',
        ],
    }),
    healthLines: () => ({ imports: [HEALTH], status: ['uploads: uploadsHealth(),'] }),
    envNames: (): EnvEntry[] => [
        {
            name: 'UPLOAD_SCAN',
            value: '',
            comment: 'clamd://<host>:<port> or unix:///<path> scans every upload; empty: none',
        },
        {
            name: 'UPLOAD_SCAN_FAIL',
            value: 'closed',
            comment: 'closed refuses uploads while the scan fails; open keeps them',
        },
        { name: 'FILES_CORP', value: '', comment: 'cross-origin lets other origins embed public files' },
    ],
    composeEnv: () => ['UPLOAD_SCAN', 'UPLOAD_SCAN_FAIL', 'FILES_CORP'],
    finish: (_model, files) => withInputChecks(files),
    readme: () => README,
};
