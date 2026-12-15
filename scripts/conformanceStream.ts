// The runner's stream client (`stream: open | read | close`, runner keys of 0.6): one GET kept open per name, its
// Server-Sent Events read in the background.

import type { Answer, Json } from './conformanceRules.ts';

/**
 * One SSE message with a `data:` field: `{id, event, data}`, `event` left out when the message has none; `id` is the
 * last event id as a browser keeps it (null before the first).
 */
export interface SseState {
    retry: number | null;
    lastId: string | null;
    items: Json[];
    comments: number;
}

/** Feeds lines of an event stream into the state; returns the text after the last line break (a partial line). */
export const feedSse = (state: SseState & { pending: Json }, text: string): string => {
    const lines = text.split(/\r\n|\r|\n/);
    const rest = lines.pop() ?? '';
    for (const line of lines) {
        if (line === '') {
            const p = state.pending;
            if (p.data !== undefined) {
                let data: Json = p.data.join('\n');
                try {
                    data = JSON.parse(data);
                } catch { /* not JSON: kept as text */ }
                state.items.push({ id: state.lastId, ...(p.event === undefined ? {} : { event: p.event }), data });
            }
            state.pending = {};
            continue;
        }
        if (line.startsWith(':')) {
            state.comments++;
            continue;
        }
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'data') (state.pending.data ??= []).push(value);
        else if (field === 'event') state.pending.event = value;
        else if (field === 'id' && !value.includes('\0')) state.lastId = value;
        else if (field === 'retry' && /^\d+$/.test(value)) state.retry = Number(value);
    }
    return rest;
};

interface Connection extends SseState {
    pending: Json;
    open: boolean;
    controller: AbortController;
    reader: ReadableStreamDefaultReader<string> | null;
}

export class StreamClient {
    #streams = new Map<string, Connection>();

    /** Opens the GET; a 200 `text/event-stream` answer is kept and read in the background, any other is not. */
    async open(name: string, url: string, headers: Record<string, string>, client?: Deno.HttpClient): Promise<Answer> {
        this.close(name);
        const controller = new AbortController();
        let res: Response;
        try {
            res = await fetch(url, { headers, redirect: 'manual', client, signal: controller.signal });
        } catch (error) {
            return { status: 0, body: `no answer: ${(error as Error).message}` };
        }
        const answerHeaders = Object.fromEntries([...res.headers].map(([k, v]) => [k.toLowerCase(), v]));
        const isStream = (answerHeaders['content-type'] ?? '').startsWith('text/event-stream');
        if (!isStream || res.status !== 200 || res.body === null) {
            const raw = await res.text();
            let body: Json = raw;
            try {
                body = raw === '' ? null : JSON.parse(raw);
            } catch { /* not JSON */ }
            return { status: res.status, body, headers: answerHeaders, raw };
        }
        const conn: Connection = {
            open: true,
            retry: null,
            lastId: null,
            items: [],
            comments: 0,
            pending: {},
            controller,
            reader: null,
        };
        this.#streams.set(name, conn);
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        conn.reader = reader;
        (async () => {
            let rest = '';
            try {
                while (true) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    rest = feedSse(conn, rest + value);
                }
            } catch { /* closed by the client or the network */ }
            conn.open = false;
        })();
        return { status: res.status, body: null, headers: answerHeaders, raw: '' };
    }

    /** Everything the connection received so far. */
    read(name: string): Answer {
        const conn = this.#streams.get(name);
        if (conn === undefined) throw new Error(`stream: nothing open as ${name}`);
        const body = {
            open: conn.open,
            retry: conn.retry,
            total: conn.items.length,
            items: structuredClone(conn.items),
            comments: conn.comments,
        };
        return { status: 200, body, raw: JSON.stringify(body) };
    }

    /** Closes the connection from the client side. */
    close(name: string): boolean {
        const conn = this.#streams.get(name);
        if (conn === undefined) return false;
        conn.controller.abort();
        // An abort alone does not end the body of an earlier fetch while a later one is open; the cancel does.
        conn.reader?.cancel().catch(() => {});
        conn.open = false;
        return true;
    }

    /** Closes every stream (the end of a scenario, before the teardown). */
    closeAll(): void {
        for (const name of this.#streams.keys()) this.close(name);
    }
}
