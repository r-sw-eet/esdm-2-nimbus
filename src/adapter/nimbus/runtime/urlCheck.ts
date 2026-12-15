// The URL check of a webhook (R17-53, R17-60): a customer URL is a request the app makes for a stranger, so private
// ranges are refused at the door and at each send, and each send connects only to an address it checked. The client
// speaks HTTP/1.1 over the checked socket itself; `fetch` cannot pin an address. 0020 reuses it for push and chat URLs.

/** WEBHOOK_BLOCKED_RANGES of the blueprint constants; IPv4-mapped IPv6 of each v4 range is checked as the v4 address. */
export const WEBHOOK_BLOCKED_RANGES: readonly string[] = [
    '0.0.0.0/8',
    '10.0.0.0/8',
    '100.64.0.0/10',
    '127.0.0.0/8',
    '169.254.0.0/16',
    '172.16.0.0/12',
    '192.168.0.0/16',
    '224.0.0.0/4',
    '240.0.0.0/4',
    '::/128',
    '::1/128',
    'fc00::/7',
    'fe80::/10',
    'ff00::/8',
];
export const WEBHOOK_URL_MAX = 2048;
export const WEBHOOK_TIMEOUT_MS = 10_000;
export const WEBHOOK_ANSWER_BYTES = 65_536;
export const PRIVATE_HOSTS_ENV = 'WEBHOOK_PRIVATE_HOSTS';

/** The reason words of a failed send (R10-6, R17-60). */
export type SendReason = 'refused' | 'timeout' | 'dns' | 'tls' | 'reset' | 'blocked';

/** A send that got no 2xx answer: `HTTP <status>` or one of the reason words. */
export class SendFailed extends Error {
    constructor(readonly reason: string) {
        super(reason);
        this.name = 'SendFailed';
    }
}

// ---- addresses ----

const v4Bytes = (text: string): number[] | null => {
    const parts = text.split('.');
    if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)) return null;
    return parts.map(Number);
};

const v6Bytes = (text: string): number[] | null => {
    let rest = text.toLowerCase().replace(/%.*$/, '');
    if (rest.includes('.')) {
        const last = rest.lastIndexOf(':');
        const v4 = v4Bytes(rest.slice(last + 1));
        if (v4 === null) return null;
        const word = (hi: number, lo: number) => ((hi << 8) | lo).toString(16);
        rest = rest.slice(0, last + 1) + word(v4[0], v4[1]) + ':' + word(v4[2], v4[3]);
    }
    const halves = rest.split('::');
    if (halves.length > 2) return null;
    const words = (part: string): number[] | null => {
        if (part === '') return [];
        const out: number[] = [];
        for (const word of part.split(':')) {
            if (!/^[0-9a-f]{1,4}$/.test(word)) return null;
            out.push(parseInt(word, 16));
        }
        return out;
    };
    const head = words(halves[0]);
    const back = halves.length === 2 ? words(halves[1]) : [];
    if (head === null || back === null) return null;
    const gap = 8 - head.length - back.length;
    if (halves.length === 2 ? gap < 1 : gap !== 0) return null;
    return [...head, ...new Array(gap).fill(0), ...back].flatMap((w) => [w >> 8, w & 0xff]);
};

/** The bytes of an IP literal (4 or 16), or null for a name. Brackets of a URL host are allowed. */
export const ipBytes = (host: string): number[] | null => {
    const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
    return bare.includes(':') ? v6Bytes(bare) : v4Bytes(bare);
};

const inRange = (bytes: number[], range: string): boolean => {
    const [base, bits] = range.split('/');
    const net = ipBytes(base)!;
    if (net.length !== bytes.length) return false;
    const width = Number(bits);
    for (let i = 0; i < width; i++) {
        const bit = (b: number[]) => (b[i >> 3] >> (7 - (i & 7))) & 1;
        if (bit(bytes) !== bit(net)) return false;
    }
    return true;
};

/** Whether an address lies in WEBHOOK_BLOCKED_RANGES; an IPv4-mapped IPv6 address counts as its IPv4 address. */
export const blockedAddress = (address: string): boolean => {
    const bytes = ipBytes(address);
    if (bytes === null) return false;
    const mapped = bytes.length === 16 && bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 0xff &&
        bytes[11] === 0xff;
    const checked = mapped ? bytes.slice(12) : bytes;
    return WEBHOOK_BLOCKED_RANGES.some((range) => inRange(checked, range));
};

/** WEBHOOK_PRIVATE_HOSTS: host names a webhook may reach inside the deployment, lower case; empty by default. */
export const privateHosts = (): Set<string> =>
    new Set(
        (Deno.env.get(PRIVATE_HOSTS_ENV) ?? '').split(',').map((h) => h.trim().toLowerCase()).filter((h) => h !== ''),
    );

const hostOf = (url: URL): string => url.hostname.toLowerCase().replace(/\.$/, '');

const isLocalName = (host: string): boolean => host === 'localhost' || host.endsWith('.localhost');

/**
 * R17-52, R17-53: why a registered URL is refused, or null when it passes. No name is resolved here; the send checks
 * every resolved address (R17-60).
 */
export const urlProblem = (text: string): string | null => {
    if (text.length > WEBHOOK_URL_MAX) return `is longer than ${WEBHOOK_URL_MAX} characters`;
    if (!URL.canParse(text)) return 'is no absolute URL';
    const url = new URL(text);
    const host = hostOf(url);
    const allowed = privateHosts().has(host);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && allowed)) return 'is no https URL';
    if (url.username !== '' || url.password !== '') return 'holds user info';
    if (text.includes('#')) return 'holds a fragment';
    if (allowed) return null;
    if (isLocalName(host)) return 'names this machine';
    if (blockedAddress(host)) return 'names a private address';
    return null;
};

// ---- the send ----

export type Resolver = (host: string) => Promise<string[]>;

const systemResolver: Resolver = async (host) => {
    const found: string[] = [];
    for (const kind of ['A', 'AAAA'] as const) {
        try {
            found.push(...await Deno.resolveDns(host, kind));
        } catch {
            // no record of this kind
        }
    }
    return found;
};

let resolver: Resolver = systemResolver;

/** Tests: resolve names with this function; null restores the system resolver. */
export const setResolver = (next: Resolver | null): void => void (resolver = next ?? systemResolver);

/**
 * The address to connect to: an IP literal as it is, a name resolved with every address checked (any blocked address
 * refuses the send, so a name cannot mix a public and a private answer). A host of WEBHOOK_PRIVATE_HOSTS is
 * connected by its name.
 */
export const checkedAddress = async (url: URL): Promise<string> => {
    const host = hostOf(url);
    if (privateHosts().has(host)) return host;
    if (isLocalName(host)) throw new SendFailed('blocked');
    if (ipBytes(host) !== null) {
        if (blockedAddress(host)) throw new SendFailed('blocked');
        return host.replace(/^\[|\]$/g, '');
    }
    const addresses = await resolver(host);
    if (addresses.length === 0) throw new SendFailed('dns');
    if (addresses.some(blockedAddress)) throw new SendFailed('blocked');
    return addresses[0];
};

export interface PinnedRequest {
    url: string;
    headers: Record<string, string>;
    body: Uint8Array;
    timeoutMs?: number;
    /** Tests only: the certificates a test receiver signs with. */
    caCerts?: string[];
}

const reasonOf = (error: unknown, timedOut: boolean): string => {
    if (error instanceof SendFailed) return error.reason;
    if (timedOut) return 'timeout';
    if (error instanceof Deno.errors.ConnectionRefused) return 'refused';
    const text = `${(error as Error)?.name ?? ''} ${(error as Error)?.message ?? ''}`.toLowerCase();
    if (/certificate|tls|handshake|unknownissuer|invalidcert/.test(text)) return 'tls';
    if (/refused/.test(text)) return 'refused';
    if (/timed out|timeout/.test(text)) return 'timeout';
    return 'reset';
};

const readStatus = async (conn: Deno.Conn): Promise<number> => {
    const buffer = new Uint8Array(WEBHOOK_ANSWER_BYTES);
    let filled = 0;
    while (filled < buffer.length) {
        const n = await conn.read(buffer.subarray(filled));
        if (n === null) break;
        filled += n;
        const line = new TextDecoder().decode(buffer.subarray(0, filled));
        const end = line.indexOf('\r\n');
        if (end >= 0) {
            const status = /^HTTP\/1\.[01] (\d{3})(?: |$)/.exec(line.slice(0, end));
            if (status === null) throw new SendFailed('reset');
            return Number(status[1]);
        }
    }
    throw new SendFailed('reset');
};

/**
 * One POST to the checked address, with the URL's host as the TLS name and the Host header. No redirect is followed,
 * the whole call has `timeoutMs`, and at most WEBHOOK_ANSWER_BYTES of the answer are read. Answers the status; throws
 * SendFailed with the reason word for anything that is no answer.
 */
export const pinnedPost = async (request: PinnedRequest): Promise<number> => {
    const url = new URL(request.url);
    let timedOut = false;
    let conn: Deno.Conn | null = null;
    const timer = setTimeout(() => {
        timedOut = true;
        try {
            conn?.close();
        } catch {
            // closed already
        }
    }, request.timeoutMs ?? WEBHOOK_TIMEOUT_MS);
    try {
        const address = await checkedAddress(url);
        const tls = url.protocol === 'https:';
        const port = url.port === '' ? (tls ? 443 : 80) : Number(url.port);
        const plain = await Deno.connect({ hostname: address, port });
        conn = plain;
        if (timedOut) throw new SendFailed('timeout');
        if (tls) {
            const secured = await Deno.startTls(plain, {
                hostname: hostOf(url).replace(/^\[|\]$/g, ''),
                ...(request.caCerts === undefined ? {} : { caCerts: request.caCerts }),
            });
            conn = secured;
            await secured.handshake();
        }
        const head = [
            `POST ${url.pathname}${url.search} HTTP/1.1`,
            `Host: ${url.host}`,
            ...Object.entries(request.headers).map(([name, value]) => `${name}: ${value}`),
            `Content-Length: ${request.body.length}`,
            'Connection: close',
            '',
            '',
        ].join('\r\n');
        const bytes = new Uint8Array([...new TextEncoder().encode(head), ...request.body]);
        for (let sent = 0; sent < bytes.length;) sent += await conn.write(bytes.subarray(sent));
        return await readStatus(conn);
    } catch (error) {
        throw new SendFailed(reasonOf(error, timedOut));
    } finally {
        clearTimeout(timer);
        try {
            conn?.close();
        } catch {
            // closed already
        }
    }
};
