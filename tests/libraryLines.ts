// The bytes the move to @nimbus-cqrs 3.0.0 and the fixed MongoDB driver changes in an app of an earlier release:
// the version strings of the import map, the utils package that 3.0.0 folds into core (its import map entry and
// the `getEnv` import of each source), the two driver waivers it drops and the README sentence about them.

import { readWaivers } from '../src/adapter/nimbus/prod/audit.ts';

/** Each import map value of 3.0.0 with the value of 2.x it replaces. */
const IMPORT_LINES: [string, string][] = [
    ['"npm:@nimbus-cqrs/core@^3.0.0"', '"jsr:@nimbus-cqrs/core@^2.1.2"'],
    ['"npm:@nimbus-cqrs/hono@^3.0.0"', '"jsr:@nimbus-cqrs/hono@^2.1.2"'],
    ['"npm:@nimbus-cqrs/mongodb@^3.0.0"', '"jsr:@nimbus-cqrs/mongodb@^2.1.2"'],
    ['"npm:hono@^4.13.7"', '"npm:hono@^4.12.23"'],
    ['"npm:mongodb@7.10.0"', '"npm:mongodb@7.1.1"'],
];

/** The import map entry of 2.x that 3.0.0 drops, written back after the mongodb entry it followed (once). */
const UTILS_ENTRY =
    /^( *)("@nimbus-cqrs\/mongodb": "jsr:@nimbus-cqrs\/mongodb@\^2\.1\.2",)$(?!\n *"@nimbus-cqrs\/utils")/m;

/** The one import of the utils package of 2.x; 3.0.0 has `getEnv` in core. */
const GET_ENV = ["import { getEnv } from '@nimbus-cqrs/core';", "import { getEnv } from '@nimbus-cqrs/utils';"];

const DRIVER_WAIVERS = ['GHSA-77w5-j825-v4qm', 'GHSA-qmhq-mh7j-xr7c'];

const README_WAIVERS = [
    'The generated file waives nothing.',
    'The generated file waives the two findings of the\nMongoDB driver that the store library pins; it names why and until when.',
];

/** The text with the changes of the library move undone, so it compares with the same file of an earlier release. */
export const beforeLibrary3 = (path: string, text: string): string => {
    if (path === 'deno.json') {
        return IMPORT_LINES.reduce((out, [now, before]) => out.replaceAll(now, before), text)
            .replace(UTILS_ENTRY, '$1$2\n$1"@nimbus-cqrs/utils": "jsr:@nimbus-cqrs/utils@^2.1.2",');
    }
    if (path === 'security-waivers.yaml') {
        const kept = readWaivers(text).filter((waiver) => !DRIVER_WAIVERS.includes(waiver.id));
        return 'waivers: ' + JSON.stringify(kept) + '\n';
    }
    if (path === 'README.md') return text.replace(README_WAIVERS[0], README_WAIVERS[1]);
    return path.endsWith('.ts') ? text.replaceAll(GET_ENV[0], GET_ENV[1]) : text;
};
