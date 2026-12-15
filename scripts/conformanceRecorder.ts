// The HTTP recorder of the 0.6 runner keys (`receivers:`, `$receiver:NAME`, `receiver:`, `received:`): one item
// shape for the receivers of the side service and for the outbound mock.

import type { Answer, Json } from './conformanceRules.ts';

/**
 * The recorder inside the side service and the mock (plain JavaScript, inlined into both sources). An item is
 * `{method, path, answered, headers, body, raw}`; the bytes are kept beside it for the push decryption.
 */
export const RECORDER_JS = `const recorded = new Map();
const base64Of = (bytes) => {
    let text = '';
    for (const b of bytes) text += String.fromCharCode(b);
    return btoa(text);
};
const recordRequest = async (key, req, path, answered) => {
    const bytes = new Uint8Array(await req.arrayBuffer());
    const raw = new TextDecoder().decode(bytes);
    let body = null;
    try {
        body = raw === '' ? null : JSON.parse(raw);
    } catch {
        body = null;
    }
    const headers = Object.fromEntries([...req.headers].map(([k, v]) => [k.toLowerCase(), v]));
    if (!recorded.has(key)) recorded.set(key, []);
    recorded.get(key).push({ method: req.method, path, answered, headers, body, raw, bytes: base64Of(bytes) });
};
const recordedAnswer = (key, withBytes) => {
    const items = (recorded.get(key) ?? []).map(({ bytes, ...item }) => (withBytes ? { ...item, bytes } : item));
    return Response.json({ total: items.length, items });
};
`;

/** The receivers of the side service: what each answers next, and where a 302 points. Needs RECORDER_JS. */
export const RECEIVERS_JS = `const receiverAnswers = new Map();
const nextAnswer = (name) => {
    const plan = receiverAnswers.get(name) ?? { answers: [], then: 200 };
    return plan.answers.length > 0 ? plan.answers.shift() : plan.then;
};
const receiverRoute = async (req, url, path, ownPort) => {
    if (path.startsWith('receivers/') && req.method === 'PUT' && path.endsWith('/answers')) {
        const name = path.slice('receivers/'.length, -'/answers'.length);
        const spec = await req.json();
        receiverAnswers.set(name, { answers: [...(spec.answers ?? [])], then: spec.then ?? 200 });
        return Response.json({ ok: true });
    }
    if (path.startsWith('receivers/')) {
        const name = path.slice('receivers/'.length);
        const status = Number(nextAnswer(name));
        await recordRequest('receiver ' + name, req, url.pathname + url.search, status);
        const headers = status === 302
            ? { location: 'http://c4side:' + ownPort + '/receivers/' + name + '-redirected' }
            : {};
        return new Response(status === 204 || status === 304 ? null : '{}', {
            status,
            headers: { 'content-type': 'application/json', ...headers },
        });
    }
    if (req.method === 'GET' && path.startsWith('received/')) {
        return recordedAnswer('receiver ' + path.slice('received/'.length), url.searchParams.get('bytes') === '1');
    }
    return null;
};
`;

/** `$receiver:<name>` as the side service is reached inside the compose network. */
export const receiverUrl = (name: string, port: number): string => `http://c4side:${port}/receivers/${name}`;

const RECEIVER_REF = /\$receiver:([A-Za-z0-9._-]+)/g;

/** `$receiver:<name>` in every string of a value. */
export const resolveReceivers = (value: Json, port: number): Json => {
    if (typeof value === 'string') return value.replace(RECEIVER_REF, (_, name: string) => receiverUrl(name, port));
    if (Array.isArray(value)) return value.map((v) => resolveReceivers(v, port));
    if (value !== null && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveReceivers(v, port)]));
    }
    return value;
};

/** Whether a scenario names a receiver anywhere (the side service then runs). */
export const usesReceivers = (scenario: Json): boolean =>
    Array.isArray(scenario?.receivers) && scenario.receivers.length > 0 ||
    JSON.stringify(scenario ?? null).includes('$receiver:');

/** Where `received:` reads: a receiver of the side service, or an outbound system of the mock. */
export const receivedUrl = (
    spec: Json,
    ports: { side: number | null; mock: number | null },
    withBytes = false,
): string => {
    const bytes = withBytes ? '?bytes=1' : '';
    if (spec !== null && typeof spec === 'object' && spec.outbound !== undefined) {
        if (ports.mock === null) throw new Error('received: the run has no outbound mock (no outbound wiring)');
        return `http://127.0.0.1:${ports.mock}/mock/${spec.outbound}/recorded${bytes}`;
    }
    if (ports.side === null) throw new Error('received: the run has no side service (no `receivers:`)');
    return `http://127.0.0.1:${ports.side}/received/${spec}${bytes}`;
};

/** `received:` as an answer `{total, items}`, oldest first. */
export async function received(
    spec: Json,
    ports: { side: number | null; mock: number | null },
    withBytes = false,
): Promise<Answer> {
    const res = await fetch(receivedUrl(spec, ports, withBytes));
    const raw = await res.text();
    return { status: res.status, body: JSON.parse(raw), raw };
}

/** `receiver: { name, answers, then }`: what the receiver answers from now on; makes no call to the app. */
export async function setReceiver(spec: Json, sidePort: number | null): Promise<Answer> {
    if (sidePort === null) throw new Error('receiver: the run has no side service (no `receivers:`)');
    if (typeof spec?.name !== 'string') throw new Error('receiver: needs a name');
    const res = await fetch(`http://127.0.0.1:${sidePort}/receivers/${spec.name}/answers`, {
        method: 'PUT',
        body: JSON.stringify({ answers: spec.answers ?? [], then: spec.then ?? 200 }),
    });
    await res.body?.cancel();
    return { status: res.status, body: { ok: res.ok } };
}

/** The body bytes of a recorded item (kept base64 beside it). */
export const itemBytes = (item: Json): Uint8Array =>
    Uint8Array.from(atob(String(item?.bytes ?? '')), (c) => c.charCodeAt(0));
