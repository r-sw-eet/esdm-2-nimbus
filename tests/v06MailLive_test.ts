// Mail content (0014) in a running app: an unset `${NAME}` sender is not sent and counts (R17-21).

import { assertEquals } from '@std/assert';
import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { loadWiring } from '../src/model/wiring.ts';
import type { TargetName } from './family.ts';
import { BOTH, withApp } from './live.ts';
import { privateApp, UNPUBLISHED } from './v06Kit.ts';

const ADAPTERS = {
    'nimbus-esdb': () => new NimbusEventSourcingDbAdapter(),
    'nimbus-postgres': () => new NimbusPostgresAdapter(),
};

/** The 0014 example with its sender address read from `POSTBOX_SENDER`. */
const senderApp = async (target: TargetName): Promise<Map<string, string>> => {
    const dir = await privateApp('0014-mail-content');
    try {
        const template = `${dir}/external-systems/outbound/welcome.mail.yaml`;
        const text = await Deno.readTextFile(template);
        await Deno.writeTextFile(
            template,
            text.replace('email: noreply@directory.example', 'email: ${POSTBOX_SENDER}'),
        );
        const model = createModel(await loadDirectory(`${dir}/model`));
        model.wiring = await loadWiring(`${dir}/model`, null);
        return ADAPTERS[target]().generate(model, { appName: 'mail-content' }).files();
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

const SENDER_UNSET = `import { sendWelcomeMail } from './src/external/calls.ts';
const server = await standIn((_, wire) => wire.send(201, {}));
const ID = 'handler_send_welcome_mail_1';
Deno.env.set('POSTBOX_BASE_URL', server.url);
const told = async (call) => await call().then(() => 'sent', (e) => [e.message, e.transient]);
const mail = () => told(() => sendWelcomeMail({ event: { email: 'a@example.org', name: 'Firma', locale: 'en' } }));
const out = {};
Deno.env.delete('POSTBOX_SENDER');
out.unset = await mail();
Deno.env.set('POSTBOX_SENDER', '');
out.empty = await mail();
await boot();
await started();
await feed(ID);
recordPauses();
await post('/listing/list-company', { id: 'a', name: 'Firma', email: 'a@example.org', locale: 'en' });
await untilState('halted', ID);
const { attempts, error } = await status(ID);
out.halt = [attempts, error.endsWith(out.empty[0])];
out.requests = server.asked.length;
Deno.env.set('POSTBOX_SENDER', 'team@example.test');
await ops('retry', ID);
await settled(ID);
out.after = [(await status(ID)).state, server.asked.map((a) => [a.body.sender, a.body.subject])];
return out;`;

for (const target of BOTH) {
    // blueprint-test: R17-21.sender-env
    Deno.test({
        name: `${target}: an unset \${NAME} sender is not sent and counts with <NAME> is not set`,
        ignore: UNPUBLISHED === null,
        fn: async () => {
            const files = await senderApp(target);
            await withApp(
                target,
                { files: (own) => (own.clear(), files.forEach((v, k) => own.set(k, v))) },
                async (app) => {
                    const got = await app.ask(SENDER_UNSET);
                    const failed = ['postbox.send-welcome-mail POST /smtp/email: POSTBOX_SENDER is not set', false];
                    assertEquals(got, {
                        unset: failed,
                        empty: failed,
                        halt: [3, true],
                        requests: 0,
                        after: ['running', [[{ name: 'Directory', email: 'team@example.test' }, 'Welcome, Firma']]],
                    });
                },
            );
        },
    });
}
