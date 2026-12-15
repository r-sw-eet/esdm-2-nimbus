// Mail content (0014, R17-16 to R17-22): a templated call renders its mail before it sends.

import type { Model } from '../../../model/types.ts';
import { senderEnv, templateOf, usesTemplates } from '../../../lint/v06/mailTemplate.ts';
import { EXTERNAL_CALLS_PATH, externalCalls } from '../externalEmitter.ts';
import { hooked, type Part05, v05On, v06On } from '../parts.ts';

export const MAIL_RENDER_PATH = 'src/shared/mailRender.ts';

/** The `${NAME}` sender addresses of the templates the calls name, sorted. */
const senderEnvs = (model: Model): string[] => {
    const names = new Set<string>();
    for (const [system, doc] of model.wiring.outbound) {
        for (const capability of Object.keys((doc['calls'] ?? {}) as Record<string, unknown>)) {
            const sender = (templateOf(model, system, capability)?.doc['sender'] ?? {}) as Record<string, unknown>;
            const env = senderEnv(sender['email']);
            if (env !== null) names.add(env);
        }
    }
    return [...names].sort();
};

export const mailTemplatePart: Part05 = {
    release: '0.6',
    moduleNames: ['mailTemplate'],
    used: usesTemplates,
    // The calls module is emitted again with the templates, which the shared emission does not see.
    files: (model, adapter) =>
        adapter.wiring === null ? [] : [
            [EXTERNAL_CALLS_PATH, externalCalls(adapter.wiring, model)],
            [
                MAIL_RENDER_PATH,
                hooked(Deno.readTextFileSync(new URL('../runtime/mailRender.ts', import.meta.url)), v05On(), v06On()),
            ],
        ],
    composeEnv: senderEnvs,
    moduleFiles: () => ({ mailTemplate: [MAIL_RENDER_PATH, EXTERNAL_CALLS_PATH] }),
};
