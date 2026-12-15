import type { Model } from '../model/types.ts';
import { settleLedger, writeSettled } from '../cli/stubLedger.ts';

/** The generator's own list of what it wrote, one path per line. */
export const LIST_PATH = '.generated-files';

/** The folder of the generated stub interfaces (1005); their bodies live outside the generated tree. */
const STUB_INTERFACES = 'src/custom/';

const ignoreMissing = (error: unknown): null => {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
};

/** A relative path below the output folder: not absolute, no `..` part, no backslash and no NUL (R15-68). */
const inside = (path: string): boolean =>
    path !== '' && !path.startsWith('/') && !/[\\\0]/.test(path) && !path.split('/').includes('..');

/** An in-memory tree of files an adapter wants written, keyed by relative path. */
export class GeneratedProject {
    private readonly fileMap = new Map<string, string>();

    add(relativePath: string, contents: string): void {
        this.fileMap.set(relativePath.replace(/^\/+/, ''), contents);
    }

    files(): Map<string, string> {
        return this.fileMap;
    }

    /** Writes the tree, and removes what the last generation wrote there and this one does not. */
    async writeTo(directory: string): Promise<void> {
        const outside = [...this.fileMap.keys()].find((path) => !inside(path));
        if (outside !== undefined) {
            throw new Error(`a generated path leads out of the output folder: ${JSON.stringify(outside)}`);
        }
        const root = directory.replace(/\/+$/, '');
        for (const path of await this.lastWritten(root)) {
            if (!this.fileMap.has(path)) await Deno.remove(`${root}/${path}`).catch(ignoreMissing);
        }
        this.add(LIST_PATH, [...this.fileMap.keys()].filter((p) => p !== LIST_PATH).sort().join('\n') + '\n');
        for (const [relativePath, contents] of this.fileMap) {
            const target = `${root}/${relativePath}`;
            const dir = target.slice(0, target.lastIndexOf('/'));
            await Deno.mkdir(dir, { recursive: true });
            await Deno.writeTextFile(target, contents);
        }
        // R17-164: a tree without a custom stub still settles the bodies an older generation left (none: no change).
        if (![...this.fileMap.keys()].some((path) => path.startsWith(STUB_INTERFACES))) {
            await writeSettled(root, await settleLedger(root, []));
        }
    }

    /** The files of the last generation by its own list; a line that leads out of the folder is none of them. */
    private async lastWritten(root: string): Promise<string[]> {
        const list = await Deno.readTextFile(`${root}/${LIST_PATH}`).catch(ignoreMissing);
        return (list ?? '').split('\n').filter(inside);
    }
}

/**
 * A generation target: one framework + database + event-sourcing library combo
 * (e.g. nimbus-eventsourcingdb). Adapters are the *only* place that knows
 * about a concrete stack; everything upstream is framework-agnostic.
 */
export interface Adapter {
    /** Stable target id selected on the CLI with --target. */
    name(): string;

    description(): string;

    /** Short stack slug — the subdirectory each target writes into under `generated/`. */
    slug(): string;

    generate(model: Model, options: Record<string, unknown>): GeneratedProject;
}
