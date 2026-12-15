// The compose file of an app with own sign-in names each variable of a role once: the personal store already
// gives PG_URL on EventSourcingDB, and a second PG_URL makes the file unreadable for compose.

import { assertEquals } from '@std/assert';
import { parse } from '@std/yaml';
import { BOTH } from './live.ts';
import { v04App } from './v04DoorsKit.ts';

for (const target of BOTH) {
    Deno.test(`${target}: the sign-in app's compose file names PG_URL at most once per role`, async () => {
        const files = await v04App('v04-sign-in', target);
        const text = files.get('compose.yaml')!;
        // A strict parser refuses a mapping that names one key twice.
        const compose = parse(text) as { services: Record<string, { environment?: Record<string, string> }> };
        for (const role of ['api', 'worker']) {
            const lines = text.split('\n');
            const start = lines.findIndex((line) => line === `  ${role}:`);
            const end = lines.findIndex((line, i) => i > start && /^ {2}\S/.test(line));
            const named = lines.slice(start, end === -1 ? undefined : end).filter((l) => /^\s+PG_URL:/.test(l));
            assertEquals(named.length <= 1, true, `${role}: ${named.join(' | ')}`);
            assertEquals(typeof compose.services[role], 'object');
        }
    });
}
