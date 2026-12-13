import { assert, assertEquals, assertThrows } from '@std/assert';
import {
    accessScope,
    CALLER_GUARD_SCOPE,
    compileFeel,
    compilePredicate,
    readsCaller,
} from '../src/adapter/nimbus/feelTs.ts';
import * as feel from '../src/adapter/nimbus/runtime/feel.ts';
import { checkFeel, FeelError, parseFeel } from '../src/feel/feel.ts';
import { CALLER } from '../src/lint/accessRules.ts';
import { caller } from './v04DecideKit.ts';

// `caller` as a value source of FEEL (R15-13) and the access rule compiled over `caller`, `data`, `state` (R15-14).

const ADMIN_A = caller({ subject: 'u-ann', tenant: 'c-a', actors: ['company-admin'] });
const SUPPORT = caller({ subject: 'u-sup', actors: ['support-agent'] });

/** What an access rule answers in the emitted code. */
const access = (text: string, create: boolean, state: unknown, data: unknown, who: unknown): unknown =>
    new Function('feel', 'state', 'command', 'caller', 'return ' + compileFeel(parseFeel(text), accessScope(create)))(
        feel,
        state,
        { data },
        who,
    );

/** What a guard answers in the emitted code when it reads `caller`. */
const guard = (text: string, state: unknown, who: unknown): unknown =>
    new Function('feel', 'state', 'caller', 'return ' + compilePredicate(parseFeel(text), CALLER_GUARD_SCOPE))(
        feel,
        state,
        who,
    );

// blueprint-test: R15-13.caller-in-feel
Deno.test('"x" in a list expression parses as list contains over that list', () => {
    assertEquals(parseFeel('"support-agent" in caller.actors'), {
        t: 'call',
        fn: 'list contains',
        args: [{ t: 'path', target: { t: 'id', name: 'caller' }, property: 'actors' }, {
            t: 'str',
            v: 'support-agent',
        }],
    });
    assertEquals(parseFeel('status in ["a", "b"]').t, 'in');
    assertEquals(parseFeel('n in [1..3]').t, 'and');
    assertThrows(() => parseFeel('"x" in'), FeelError);
});

// blueprint-test: R15-13.caller-in-feel
Deno.test('caller.tenant and "x" in caller.actors are checked against the caller type', () => {
    const scope = { caller: CALLER, state: { is: 'object', of: { id: { is: 'string' } } } } as const;
    assertEquals(checkFeel(parseFeel('state.id = caller.tenant or "support-agent" in caller.actors'), scope), []);
    assert(checkFeel(parseFeel('1 in caller.actors'), scope).length > 0, 'a number is never an actor');
    assert(checkFeel(parseFeel('"x" in caller.tenant'), scope).length > 0, 'a tenant is no list');
});

// blueprint-test: R15-13.caller-in-feel
Deno.test('caller.tenant and "x" in caller.actors evaluate in rules', () => {
    const rule = 'state.id = caller.tenant or "support-agent" in caller.actors';
    assertEquals(access(rule, false, { id: 'c-a' }, {}, ADMIN_A), true);
    assertEquals(access(rule, false, { id: 'c-b' }, {}, ADMIN_A), false);
    assertEquals(access(rule, false, { id: 'c-b' }, {}, SUPPORT), true);
    assertEquals(guard('caller.subject = "u-ann" and amount > 0', { amount: 2 }, ADMIN_A), true);
    assertEquals(guard('"company-admin" in caller.actors', {}, SUPPORT), false);
    assertEquals(readsCaller(parseFeel('amount > 0')), false);
    assertEquals(readsCaller(parseFeel('amount > 0 and "x" in caller.actors')), true);
});

// blueprint-test: R15-14.access-rule
Deno.test('an access rule reads the request as data and sees no state on a create', () => {
    assertEquals(
        access('state = null and data.companyId = caller.tenant', true, null, { companyId: 'c-a' }, ADMIN_A),
        true,
    );
    assertEquals(access('state.id = caller.tenant', true, null, {}, ADMIN_A), false);
    // FEEL gives null where two types do not compare: the rule has no answer, which the app refuses with a 500.
    assertEquals(access('state.name >= caller.tenant', false, { name: 'Beta' }, {}, SUPPORT), null);
});
