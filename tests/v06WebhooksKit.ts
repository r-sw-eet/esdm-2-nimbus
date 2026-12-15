// What the tests of outbound webhooks (0015) share: the private example 0015-outbound-webhooks generated on a target,
// optionally with its model text changed, and a receiver that records each delivery with its raw bytes.

import { Buffer } from 'node:buffer';
import { generateApp, privateApp } from './v06Kit.ts';

export const EXAMPLE = '0015-outbound-webhooks';
export const MODEL_FILE = 'model/orders.esdm.yaml';

/** The example's app on a target; `edit` changes the model text, `auth` false leaves out `wiring/auth.yaml`. */
export const webhookApp = async (
    target: 'nimbus-eventsourcingdb' | 'nimbus-postgres',
    { edit = (text: string) => text, auth = true, skipLint = true }: {
        edit?: (text: string) => string;
        auth?: boolean;
        skipLint?: boolean;
    } = {},
): Promise<{ code: number; log: string[]; files: Map<string, string> }> => {
    const dir = await privateApp(EXAMPLE);
    try {
        const path = `${dir}/${MODEL_FILE}`;
        await Deno.writeTextFile(path, edit(await Deno.readTextFile(path)));
        if (!auth) await Deno.remove(`${dir}/wiring/auth.yaml`);
        return await generateApp(dir, target, { skipLint });
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

/** The example without any `delivers` annotation. */
export const withoutDelivers = (text: string): string =>
    text.replace(/\n\s*esdm-extensions\.io\/delivers: [^\n]*/g, '').replace(
        /\nmetadata:\n {2}annotations:\n(?=\S)/g,
        '\n',
    );

/** One delivery as a receiver got it. */
export interface Received {
    path: string;
    headers: Record<string, string>;
    raw: Uint8Array;
    body: Record<string, unknown>;
    answered: number;
}

/** A receiver on 127.0.0.1: each path answers with the next status set for its name, then 200. */
export const receiver = () => {
    const got: Received[] = [];
    const answers = new Map<string, number[]>();
    let hold: Promise<void> | null = null;
    const server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen: () => {} }, async (request) => {
        const raw = new Uint8Array(await request.arrayBuffer());
        const path = new URL(request.url).pathname;
        let body: Record<string, unknown> = {};
        try {
            body = JSON.parse(new TextDecoder().decode(raw));
        } catch {
            body = {};
        }
        const item: Received = { path, headers: Object.fromEntries(request.headers), raw, body, answered: 0 };
        got.push(item);
        if (hold !== null) await hold;
        item.answered = answers.get(path)?.shift() ?? 200;
        return new Response(null, { status: item.answered });
    });
    const { port } = server.addr as Deno.NetAddr;
    return {
        url: (name: string) => `http://127.0.0.1:${port}/receivers/${name}`,
        got,
        of: (name: string) => got.filter((item) => item.path === `/receivers/${name}`),
        answer: (name: string, next: number[]) => void answers.set(`/receivers/${name}`, [...next]),
        /** Requests wait until the returned function is called. */
        holdAnswers: (): () => void => {
            let release = () => {};
            hold = new Promise<void>((resolve) => (release = resolve));
            return () => {
                hold = null;
                release();
            };
        },
        close: () => server.shutdown(),
    };
};

/** The lowercase hex HMAC-SHA256 of raw bytes, computed with openssl. */
export const opensslHmac = async (secret: string, raw: Uint8Array): Promise<string> => {
    const child = new Deno.Command('openssl', {
        args: ['dgst', '-sha256', '-mac', 'HMAC', '-macopt', `hexkey:${Buffer.from(secret).toString('hex')}`],
        stdin: 'piped',
        stdout: 'piped',
    }).spawn();
    const writer = child.stdin.getWriter();
    await writer.write(raw);
    await writer.close();
    const out = new TextDecoder().decode((await child.output()).stdout);
    return out.trim().split(/\s+/).pop()!.toLowerCase();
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
