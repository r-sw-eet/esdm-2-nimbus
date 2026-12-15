// What the tests of notifications (0020) share: the private example 0020-notifications generated on a target, by
// default without the team chat host, whose issuer a test without the runner cannot serve.

import { generateApp, privateApp } from './v06Kit.ts';

export const EXAMPLE = '0020-notifications';
export const MODEL_FILE = 'model/directory.esdm.yaml';
export const NOTIFY_FILE = 'model/inquiry-received.notify.yaml';
export const NOTICE_FILE = 'model/inquiry-received.notice.yaml';

/** Changes of files by their path in the example; null removes the file. */
export type Edits = Partial<Record<string, ((text: string) => string) | null>>;

/** Leaves out the host `team` of auth.yaml and the `host-feed` channel. */
export const withoutHost: Edits = {
    'wiring/auth.yaml': (text) => text.replace(/\n {2}hosts:\n[\s\S]*$/, '\n'),
    [NOTIFY_FILE]: (text) => text.replace(/\n {2}host-feed:[^\n]*/, ''),
    'external-systems/outbound/teamfeed.yaml': null,
    [MODEL_FILE]: (text) => text.replace(/\n---\n[^-]*?kind: external-system\nname: teamfeed\n[\s\S]*?(?=\n---\n)/, ''),
};

/** The example's app on a target; `edits` change files by their path in the example. */
export const notifyApp = async (
    target: 'nimbus-eventsourcingdb' | 'nimbus-postgres',
    edits: Edits = withoutHost,
): Promise<{ code: number; log: string[]; files: Map<string, string> }> => {
    const dir = await privateApp(EXAMPLE);
    try {
        for (const [path, edit] of Object.entries(edits)) {
            if (edit === undefined) continue;
            if (edit === null) {
                await Deno.remove(`${dir}/${path}`);
                continue;
            }
            await Deno.writeTextFile(`${dir}/${path}`, edit(await Deno.readTextFile(`${dir}/${path}`)));
        }
        return await generateApp(dir, target, { skipLint: true });
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

/** Polls until `ask` answers something other than undefined. */
export const until = async <T>(ask: () => Promise<T | undefined> | T | undefined, ms = 30_000): Promise<T> => {
    const deadline = Date.now() + ms;
    for (;;) {
        const answer = await ask();
        if (answer !== undefined) return answer;
        if (Date.now() > deadline) throw new Error('waited in vain');
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
};
