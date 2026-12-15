// The ledger of the custom code stubs (1005): which body the generator wrote, so a body nobody touched is rewritten and
// any other body is owned and never written again (R17-159, R17-162, R17-164).

import { createHash } from 'node:crypto';

/** The ledger at the root of the generated app (CUSTOM_LEDGER). */
export const LEDGER_PATH = '.custom-stubs.json';

export type Seat = 'command' | 'policy';

/** One stub of the ledger: its body path, the hash of the body last written and the signature it was written for. */
export interface LedgerEntry {
    seat: Seat;
    body: string;
    sha256: string;
    signature: string;
    removed?: true;
}

export interface Ledger {
    version: 1;
    stubs: Record<string, LedgerEntry>;
}

/** A stub of the model as the ledger needs it: the fresh body for its current signature. */
export interface StubFile {
    name: string;
    seat: Seat;
    body: string;
    signature: string;
    fresh: string;
}

/** The hash of a body the generator never wrote (the ledger was lost): no body has it, so it stays owned. */
export const NOT_WRITTEN = '0'.repeat(64);

/** fresh: the bytes the generator wrote; owned: written by hand; drifted: owned, for another signature. */
export type BodyState = 'fresh' | 'owned' | 'drifted' | 'missing';

export const sha256 = (text: string): string =>
    createHash('sha256').update(new TextEncoder().encode(text)).digest('hex');

/** R17-161: the id of the first line that holds `esdm-stub: <name> ` and 16 hex digits; null without one. */
export const markerOf = (text: string, name: string): string | null => {
    const marker = new RegExp(`esdm-stub: ${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} ([0-9a-f]{16})`);
    for (const line of text.split('\n')) {
        const found = marker.exec(line);
        if (found !== null) return found[1];
    }
    return null;
};

const sorted = (value: unknown): unknown =>
    value === null || typeof value !== 'object' || Array.isArray(value) ? value : Object.fromEntries(
        Object.keys(value).sort().map((key) => [key, sorted((value as Record<string, unknown>)[key])]),
    );

export const ledgerText = (ledger: Ledger): string => JSON.stringify(sorted(ledger), null, 2) + '\n';

/** R17-162: a missing or unreadable ledger is none, so every body on disk is owned. */
export const readLedger = async (root: string): Promise<Ledger | null> => {
    try {
        const ledger = JSON.parse(await Deno.readTextFile(`${root}/${LEDGER_PATH}`));
        return ledger?.version === 1 && ledger.stubs !== null && typeof ledger.stubs === 'object' ? ledger : null;
    } catch {
        return null;
    }
};

export const readBody = async (root: string, body: string): Promise<string | null> => {
    try {
        return await Deno.readTextFile(`${root}/${body}`);
    } catch (error) {
        if (error instanceof Deno.errors.NotFound) return null;
        throw error;
    }
};

/** Whether the ledger names this body with the hash of these bytes: the generator may write it again. */
export const isFresh = (ledger: Ledger | null, name: string, text: string): boolean =>
    ledger?.stubs[name] !== undefined && ledger.stubs[name].sha256 === sha256(text);

/** The state of one stub's body on disk against the current signature, and the id its marker names. */
export const bodyState = (
    ledger: Ledger | null,
    stub: { name: string; signature: string },
    text: string | null,
): { state: BodyState; written: string | null } => {
    if (text === null) return { state: 'missing', written: null };
    const written = markerOf(text, stub.name);
    if (isFresh(ledger, stub.name, text)) return { state: 'fresh', written };
    return { state: written === stub.signature ? 'owned' : 'drifted', written };
};

/** R17-163: the refusal lines of every owned body whose marker is missing or names another signature. */
export const driftOf = async (root: string, stubs: readonly StubFile[]): Promise<string[]> => {
    const ledger = await readLedger(root);
    const lines: string[] = [];
    for (const stub of stubs) {
        const { state, written } = bodyState(ledger, stub, await readBody(root, stub.body));
        if (state !== 'drifted') continue;
        lines.push(
            `1005-E3: custom stub '${stub.name}' drifted: the body ${stub.body} was written for ${
                written ?? 'none'
            }, ` +
                `the interface is now ${stub.signature}; fix: \`custom adopt ${stub.name}\` (overwrites the body), ` +
                `or edit the body and set its marker line to: esdm-stub: ${stub.name} ${stub.signature}`,
        );
    }
    return lines;
};

const warn = (line: string): void => console.log(`  warning ${line}`);

/**
 * R17-162, R17-164: writes every missing or fresh body, keeps every owned one, deletes the fresh body of a stub that
 * is gone and marks an owned one `removed`. Answers the files to write, the ledger last; without any stub and owned
 * body the old ledger is deleted and none is written.
 */
export const settleLedger = async (root: string, stubs: readonly StubFile[]): Promise<[string, string][]> => {
    const ledger = await readLedger(root);
    const next: Record<string, LedgerEntry> = {};
    const files: [string, string][] = [];
    for (const stub of stubs) {
        const text = await readBody(root, stub.body);
        if (text === null || isFresh(ledger, stub.name, text)) {
            files.push([stub.body, stub.fresh]);
            next[stub.name] = {
                seat: stub.seat,
                body: stub.body,
                sha256: sha256(stub.fresh),
                signature: stub.signature,
            };
            warn(`1005-W1: custom stub '${stub.name}' is the fresh body: its seat answers "not implemented"`);
        } else {
            const known = ledger?.stubs[stub.name];
            next[stub.name] = {
                seat: stub.seat,
                body: stub.body,
                sha256: known?.sha256 ?? NOT_WRITTEN,
                signature: stub.signature,
            };
        }
    }
    const named = new Set(stubs.map((stub) => stub.name));
    for (const [name, entry] of Object.entries(ledger?.stubs ?? {})) {
        if (named.has(name)) continue;
        const text = await readBody(root, entry.body);
        if (text === null) continue;
        if (sha256(text) === entry.sha256) {
            await Deno.remove(`${root}/${entry.body}`);
            continue;
        }
        next[name] = { ...entry, removed: true };
        warn(
            `1005-W2: custom stub '${name}' is no longer in the model: its owned body ${entry.body} is kept, not called`,
        );
    }
    if (Object.keys(next).length === 0) {
        await Deno.remove(`${root}/${LEDGER_PATH}`).catch((error) => {
            if (!(error instanceof Deno.errors.NotFound)) throw error;
        });
        return files;
    }
    return [...files, [LEDGER_PATH, ledgerText({ version: 1, stubs: next })]];
};

/** Writes what {@linkcode settleLedger} answers, below `root`. */
export const writeSettled = async (root: string, files: readonly [string, string][]): Promise<void> => {
    for (const [path, text] of files) {
        const target = `${root}/${path}`;
        await Deno.mkdir(target.slice(0, target.lastIndexOf('/')), { recursive: true });
        await Deno.writeTextFile(target, text);
    }
};
