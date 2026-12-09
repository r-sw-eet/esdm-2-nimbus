// A TCP proxy before a real store that breaks connections on purpose. Generated apps under test import it too.

import { Buffer } from 'node:buffer';
import net from 'node:net';

export type Cut = 'reset' | 'close';
type Connection = { silent: boolean; held: (() => void)[] | null };

/** Where row `n` of a PostgreSQL answer ends in the chunk, 0 when the chunk has no row after it. */
const endOfRow = (chunk: Buffer, n: number): number => {
    let seen = 0;
    let end = 0;
    for (let at = 0; at + 5 <= chunk.length; at += 1 + chunk.readInt32BE(at + 1)) {
        if (chunk[at] !== 'D'.charCodeAt(0)) continue;
        if (seen === n) return end;
        seen++;
        end = at + 1 + chunk.readInt32BE(at + 1);
    }
    return 0;
};

export class Proxy {
    private server: net.Server;
    private pairs = new Set<() => void>();
    private down = false;
    private frozen: (() => void)[] | null = null;
    private connections: Connection[] = [];
    private holding: string | null = null;
    private armed: { text: string; from: 'client' | 'store'; how: Cut; times: number } | null = null;
    /** How often an armed text broke a connection. */
    hits = 0;
    /** Connections taken so far. */
    taken = 0;

    private constructor(private target: URL) {
        this.server = net.createServer((client) => this.serve(client));
    }

    static async before(target: string): Promise<Proxy> {
        const proxy = new Proxy(new URL(target));
        await new Promise<void>((resolve) => proxy.server.listen(0, '127.0.0.1', resolve));
        return proxy;
    }

    /** The URL of the store behind this proxy. */
    get url(): string {
        const url = new URL(this.target.href);
        url.hostname = '127.0.0.1';
        url.port = String((this.server.address() as net.AddressInfo).port);
        return url.href;
    }

    private serve(client: net.Socket): void {
        this.taken++;
        client.on('error', () => {});
        if (this.down) return void client.resetAndDestroy();
        const store = net.connect(Number(this.target.port), this.target.hostname);
        const end = (how: Cut) => {
            this.pairs.delete(reset);
            how === 'reset' ? client.resetAndDestroy() : client.end();
            store.destroy();
        };
        const reset = () => end('reset');
        const connection: Connection = { silent: false, held: null };
        this.connections.push(connection);
        this.pairs.add(reset);
        store.on('error', reset);
        store.on('close', () => end('close'));
        client.on('close', () => end('close'));
        const pass = (from: 'client' | 'store', to: net.Socket) => (chunk: Buffer) => {
            if (connection.silent) return;
            if (this.frozen !== null) return void this.frozen.push(() => to.write(chunk));
            if (from === 'client' && this.holding !== null && chunk.includes(this.holding)) {
                this.holding = null;
                connection.held = [];
            }
            if (from === 'store' && connection.held !== null) return void connection.held.push(() => to.write(chunk));
            this.seen?.(from, chunk);
            const rows = from === 'store' && this.breakAfterRow > 0 ? endOfRow(chunk, this.breakAfterRow) : 0;
            if (rows > 0) {
                this.hits++;
                this.breakAfterRow = 0;
                to.write(chunk.subarray(0, rows), () => end('close'));
                return;
            }
            const armed = this.armed;
            if (armed !== null && armed.from === from && chunk.includes(armed.text)) {
                this.hits++;
                if (--armed.times <= 0) this.armed = null;
                return end(armed.how);
            }
            to.write(chunk);
        };
        client.on('data', pass('client', store));
        store.on('data', pass('store', client));
    }

    /** The next `times` connections on which `from` sends `text` break there, and the text does not pass. */
    arm(text: string, how: Cut = 'reset', times = 1, from: 'client' | 'store' = 'client'): void {
        this.armed = { text, from, how, times };
    }

    /** The next PostgreSQL answer with more rows than this passes up to the end of that row, then the connection closes. */
    breakAfterRow = 0;

    /** Sees every chunk on its way. */
    seen: ((from: 'client' | 'store', chunk: Buffer) => void) | null = null;

    /** Connections stay open and no byte passes until `thaw`. */
    freeze(): void {
        this.frozen ??= [];
    }

    /** The next request that holds `text` reaches the store, and its answer waits for `release`. */
    hold(text: string): void {
        this.holding = text;
    }

    /** The answers that `hold` keeps back, in parts as they came. */
    get heldParts(): number {
        return this.connections.reduce((sum, { held }) => sum + (held?.length ?? 0), 0);
    }

    release(): void {
        for (const connection of this.connections) {
            const held = connection.held ?? [];
            connection.held = null;
            for (const pass of held) pass();
        }
    }

    /** The connections of now stay open and pass no byte any more; new ones work. */
    mute(): void {
        for (const connection of this.connections) connection.silent = true;
    }

    /** New connections go to another store. */
    retarget(target: string): void {
        this.target = new URL(target);
    }

    thaw(): void {
        const held = this.frozen ?? [];
        this.frozen = null;
        for (const pass of held) pass();
    }

    disarm(): void {
        this.armed = null;
    }

    /** Every open connection is reset. */
    cut(): void {
        for (const reset of [...this.pairs]) reset();
    }

    /** The store is out of reach until `restore`. */
    sever(): void {
        this.down = true;
        this.cut();
    }

    restore(): void {
        this.down = false;
    }

    async close(): Promise<void> {
        this.cut();
        await new Promise<void>((resolve) => this.server.close(() => resolve()));
    }
}
