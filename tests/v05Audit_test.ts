// The audit log part as generated (R16-28): which apps get it and what a custom role may name.

import { assert, assertEquals } from '@std/assert';
import { auditApp, MODEL } from './v05AuditKit.ts';

const NO_AUDIT = MODEL.replace(/^ {4}esdm-extensions\.io\/audit[\w-]*: .*\n/gm, '');

Deno.test('a model without audit annotations gets no audit door, no index and no verb', async () => {
    assert(!NO_AUDIT.includes('esdm-extensions.io/audit'));
    for (const target of ['nimbus-esdb', 'nimbus-postgres'] as const) {
        const files = await auditApp(target, NO_AUDIT);
        assertEquals(files.has('src/auditModel.ts'), false);
        for (const [path, text] of files) {
            assert(!text.includes('audit_index') && !text.includes('rebuild-audit-index'), path);
        }
    }
});

Deno.test('an audited aggregate is a door custom roles may name as audit:<aggregate>', async () => {
    for (const target of ['nimbus-esdb', 'nimbus-postgres'] as const) {
        const files = await auditApp(target);
        const system = files.get('src/system/systemModel.ts')!;
        assert(system.includes('"path": "audit:company"'), system);
        assert(!system.includes('"path": "audit:office"'));
        assert(files.get('src/opsVerbs.ts')!.includes("'rebuild-audit-index'"));
        assert(files.get('src/wiring.ts')!.includes("id: 'audit-index'"));
    }
});
