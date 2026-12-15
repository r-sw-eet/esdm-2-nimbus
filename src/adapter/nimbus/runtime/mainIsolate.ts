// The main isolate of an API process holds what the process counts once (rate buckets, used challenges, the test
// clock); an HTTP worker asks it by message. Every message of this module sits under the key `isolate`, so it never
// meets the `append`, `appended`, `listening` or `stop` messages of the store and the readiness check.

type Handler = (body: unknown) => unknown;

type Ask = { kind: 'ask'; id: number; topic: string; body: unknown };
type Answer = {
    kind: 'answer';
    id: number;
    value?: unknown;
    error?: { name: string; message: string; details?: unknown };
};
type Cast = { kind: 'cast'; id: number; topic: string; body: unknown };
type Ack = { kind: 'ack'; id: number };
type Message = Ask | Answer | Cast | Ack;

const scope = globalThis as unknown as {
    postMessage(message: unknown): void;
    addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
};

const handlers = new Map<string, Handler>();
const castHandlers = new Map<string, Handler>();
const workers: Worker[] = [];
const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: unknown) => void }>();
let nextId = 0;
let inWorker = false;

/** In every isolate: what the main isolate answers to `topic`; only the main isolate's handler ever runs. */
export const handleMain = (topic: string, handler: Handler): void => void handlers.set(topic, handler);

/** In every isolate: what a cast of `topic` from the main isolate does here (and in the main isolate itself). */
export const onCast = (topic: string, handler: Handler): void => void castHandlers.set(topic, handler);

/** Whether this isolate is an HTTP worker that asks the main one. */
export const isWorkerIsolate = (): boolean => inWorker;

const errorOf = (error: unknown): Answer['error'] => {
    const e = error as { name?: string; message?: string; details?: unknown };
    return { name: String(e?.name ?? 'Error'), message: String(e?.message ?? error), details: e?.details };
};

const run = async (topic: string, body: unknown): Promise<unknown> => {
    const handler = handlers.get(topic);
    if (handler === undefined) throw new Error(`the main isolate has no handler for ${topic}`);
    return await handler(body);
};

/** The main isolate's answer to `topic`: asked by message from a worker, called directly in the main isolate. */
export const askMain = <T>(topic: string, body: unknown): Promise<T> => {
    if (!inWorker) return run(topic, body) as Promise<T>;
    const id = ++nextId;
    return new Promise<T>((resolve, reject) => {
        waiting.set(id, { resolve: resolve as (value: unknown) => void, reject });
        scope.postMessage({ isolate: { kind: 'ask', id, topic, body } satisfies Ask });
    });
};

/**
 * In the main isolate: runs the cast here and in every worker, and resolves once every worker has applied it, so a
 * request that comes after the answer sees it in any isolate.
 */
export const castAll = async (topic: string, body: unknown): Promise<void> => {
    if (inWorker) throw new Error('only the main isolate casts');
    await castHandlers.get(topic)?.(body);
    await Promise.all(workers.map((worker) => {
        const id = ++nextId;
        return new Promise<unknown>((resolve, reject) => {
            waiting.set(id, { resolve, reject });
            worker.postMessage({ isolate: { kind: 'cast', id, topic, body } satisfies Cast });
        });
    }));
};

const settle = (answer: Answer | Ack): void => {
    const pending = waiting.get(answer.id);
    waiting.delete(answer.id);
    if (pending === undefined) return;
    if (answer.kind === 'answer' && answer.error !== undefined) {
        pending.reject(Object.assign(new Error(answer.error.message), answer.error));
    } else {
        pending.resolve(answer.kind === 'answer' ? answer.value : undefined);
    }
};

/** In the main isolate, once per HTTP worker it starts: answers its asks and collects its acks. */
export const serveWorker = (worker: Worker): void => {
    workers.push(worker);
    worker.addEventListener('message', (event: MessageEvent) => {
        const message = event.data?.isolate as Message | undefined;
        if (message === undefined) return;
        if (message.kind === 'ack') return settle(message);
        if (message.kind !== 'ask') return;
        run(message.topic, message.body).then(
            (value) => worker.postMessage({ isolate: { kind: 'answer', id: message.id, value } satisfies Answer }),
            (error) =>
                worker.postMessage({
                    isolate: { kind: 'answer', id: message.id, error: errorOf(error) } satisfies Answer,
                }),
        );
    });
};

/** In an HTTP worker, before it serves: asks go to the main isolate, casts from it apply here. */
export const joinMain = (): void => {
    inWorker = true;
    scope.addEventListener('message', (event: MessageEvent) => {
        const message = event.data?.isolate as Message | undefined;
        if (message === undefined) return;
        if (message.kind === 'answer') return settle(message);
        if (message.kind !== 'cast') return;
        Promise.resolve(castHandlers.get(message.topic)?.(message.body)).finally(() =>
            scope.postMessage({ isolate: { kind: 'ack', id: message.id } satisfies Ack })
        );
    });
};
