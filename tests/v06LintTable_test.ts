// The lint codes of 0.6 (R17-1): one table, one owner per code, a fixture per code once its lane builds it, and the
// amended lints of 0.5 quiet for the constructs of 0.6.

import { assert, assertEquals } from '@std/assert';
import { exampleApp, EXAMPLES_06, findingsOf, generateApp } from './v06Kit.ts';
import { V06_CODES } from '../src/lint/v06Codes.ts';

const ROOT = new URL('../', import.meta.url).pathname;
const BLUEPRINT = `${ROOT}../esdm-extensions/blueprint/BLUEPRINT.md`;

const exists = (path: string): boolean => {
    try {
        Deno.statSync(path);
        return true;
    } catch {
        return false;
    }
};

const FIXTURES = new URL('./v06/lint/', import.meta.url).pathname;

/** The codes a text lists in the form `0013-E1 to E4, 0015-E1, E3 to E5`, expanded one by one. */
const expand = (text: string): string[] => {
    const codes: string[] = [];
    let prefix = '';
    for (const m of text.matchAll(/(?:(\d{4})-)?([EW])(\d+)(?: to [EW](\d+))?/g)) {
        prefix = m[1] ?? prefix;
        const last = m[4] === undefined ? Number(m[3]) : Number(m[4]);
        for (let n = Number(m[3]); n <= last; n++) codes.push(`${prefix}-${m[2]}${n}`);
    }
    return codes;
};

// blueprint-test: R17-1.lint-codes
Deno.test('every code of 0.6 is listed once, with one owner lane and the severity its letter says', () => {
    const codes = V06_CODES.map((c) => c.code);
    assertEquals(codes.length, new Set(codes).size, 'a code is listed twice');
    for (const c of V06_CODES) {
        assert(/^\d{4}-[EW]\d+$/.test(c.code), c.code);
        assertEquals(c.severity, c.code.includes('-E') ? 'error' : 'warning', c.code);
    }
    for (const prefix of new Set(codes.map((code) => code.slice(0, 4)))) {
        const lanes = new Set(V06_CODES.filter((c) => c.code.startsWith(prefix)).map((c) => c.lane));
        assertEquals(lanes.size, 1, `${prefix} has more than one owner: ${[...lanes].join(', ')}`);
    }
    assertEquals(V06_CODES.filter((c) => c.refusal !== undefined).map((c) => c.code), ['1005-E3']);
    assertEquals(V06_CODES.filter((c) => c.option === 'mcp').map((c) => c.code).sort(), [
        '1007-E1',
        '1007-E2',
        '1007-W1',
        '1007-W2',
    ]);
});

Deno.test({
    name: 'the table holds exactly the codes R17-1 lists',
    ignore: !exists(BLUEPRINT),
    fn: async () => {
        const blueprint = await Deno.readTextFile(BLUEPRINT);
        const rule = /- \*\*R17-1:\*\*([\s\S]*?)\n- \*\*R17-2:/.exec(blueprint)?.[1] ?? '';
        const errors = /with the\s+prefixed codes ([\s\S]*?)\(1005-E3/.exec(rule)?.[1] ?? '';
        const warnings = /It\s+warns\s+([\s\S]*?)\. Each code/.exec(rule)?.[1] ?? '';
        const want = [...expand(errors), '1005-E3', ...expand(warnings)].sort();
        assert(want.length > 60, `R17-1 lists only ${want.length} codes`);
        assertEquals(V06_CODES.map((c) => c.code).sort(), want);
    },
});

/**
 * The codes no lint fixture can raise, with the test that proves each: a fixture is one generation of one model, and
 * these need an earlier generation in the output folder or a model the name gate refuses first.
 */
const WITHOUT_FIXTURE: Record<string, string> = {
    '1005-E3': 'tests/v06Stubs_test.ts, a drifted body (needs the ledger of an earlier generation)',
    '1005-W2': 'tests/v06Stubs_test.ts, a removed stub (needs the ledger of an earlier generation)',
    '1007-E2': 'tests/v06Mcp_test.ts, a model without the name gate (decision 147: R15-68 refuses `_` first)',
};

// blueprint-test: R17-1.lint-codes
Deno.test('every code is raised by its fixture with its prefix, except the codes no fixture can raise', async () => {
    const missing: string[] = [];
    for (const c of V06_CODES) {
        if (!exists(FIXTURES + c.code)) {
            missing.push(c.code);
            continue;
        }
        // The fixture of a code is an app folder `tests/v06/lint/<code>/` whose model raises it.
        const out = await generateApp(FIXTURES + c.code, 'nimbus-eventsourcingdb');
        const found = c.refusal === 'beforeWrite'
            ? out.log.some((line) => line.startsWith(`${c.code}: `))
            : findingsOf(out.log).some((line) => line.startsWith(`${c.severity} ${c.code}: `));
        assert(found, `${c.code}: the fixture does not raise it\n${out.log.join('\n')}`);
        if (c.severity === 'error') assertEquals(out.code, 1, `${c.code}: the model is not refused`);
    }
    assertEquals(missing.sort(), Object.keys(WITHOUT_FIXTURE).sort(), 'the codes without a fixture');
    for (const proof of Object.values(WITHOUT_FIXTURE)) {
        assert(exists(new URL('../' + proof.split(',')[0], import.meta.url).pathname), proof);
    }
});

/** Every app of 0.5 and earlier: the examples of this repo, the family apps and the public spec examples. */
const earlierApps = (): string[] => {
    const roots = [`${ROOT}examples/`, `${ROOT}tests/family/examples/`, `${ROOT}../esdm-extensions/examples/`];
    return roots.flatMap((root) => {
        if (!exists(root)) return [];
        return [...Deno.readDirSync(root)].filter((e) => e.isDirectory && exists(`${root}${e.name}/model`))
            .filter((e) => !EXAMPLES_06.includes(e.name))
            .map((e) => root + e.name);
    }).sort();
};

const CODE_06 = new RegExp(`^(error|warning) (${V06_CODES.map((c) => c.code).join('|')}):`);

// blueprint-test: R17-1.lint-codes
Deno.test('a model of 0.5 raises no code of 0.6 on either target', async () => {
    const loud: string[] = [];
    const apps = earlierApps();
    assert(apps.length >= 30, `only ${apps.length} apps of 0.5 found`);
    for (const app of apps) {
        for (const target of ['nimbus-eventsourcingdb', 'nimbus-postgres']) {
            const out = await generateApp(app, target);
            loud.push(...findingsOf(out.log).filter((line) => CODE_06.test(line)).map((l) => `${app}: ${l}`));
            loud.push(...out.log.filter((line) => /^\d{4}-[EW]\d+: /.test(line)).map((l) => `${app}: ${l}`));
        }
    }
    assertEquals(loud, []);
});

/** The findings of the four amended lints and the core orphan finding R17-1 drops for the 0.6 constructs. */
const AMENDED =
    /\b(0004-E1|0005 E6|0005-E6|0002 W2|0002-W2|0002 W3|0002-W3|0010 W5|0010-W5|0010 W6|0010-W6)\b|orphan-external-system/;

Deno.test('the amended lints stay quiet for every example of 0.6', async () => {
    const loud: string[] = [];
    for (const example of EXAMPLES_06) {
        const app = await exampleApp(example);
        try {
            const out = await generateApp(app, 'nimbus-eventsourcingdb', { skipLint: false });
            loud.push(...findingsOf(out.log).filter((line) => AMENDED.test(line)).map((l) => `${example}: ${l}`));
        } finally {
            await Deno.remove(app, { recursive: true });
        }
    }
    assertEquals(loud, []);
});
