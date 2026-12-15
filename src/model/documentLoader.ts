import { parse } from '@std/yaml';
import { nameFindings } from './nameGate.ts';

export type RawDocument = Record<string, unknown>;

/** The file a loaded document came from, relative to the model folder; a symbol, so no key or JSON shows it. */
export const SOURCE_FILE: unique symbol = Symbol('esdm source file');

/** The file of a document {@linkcode loadDirectory} read, or null for one a test built. */
export const sourceOf = (document: RawDocument): string | null =>
    (document as { [SOURCE_FILE]?: string })[SOURCE_FILE] ?? null;

/** Parses one YAML document; an empty one is an empty mapping, and everything else than a mapping names its file. */
export const parseMapping = (text: string, file: string): RawDocument => {
    let parsed: unknown;
    try {
        // YAML 1.2, as the other languages read it: an unquoted day is a text, not a date object.
        parsed = parse(text, { schema: 'core' }) ?? {};
    } catch (error) {
        throw new Error(`${file}: ${(error as Error).message.split('\n')[0]}`);
    }
    if (/^\s*(- +)?<<\s*:/m.test(text)) {
        throw new Error(`${file}: a merge key "<<" is not YAML 1.2, write the keys out`);
    }
    if (typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`${file}: a document is not a YAML mapping`);
    }
    return parsed as RawDocument;
};

/**
 * Loads ESDM YAML files (one or many documents per file, separated by `---`)
 * from a directory tree into raw plain objects.
 */
export const loadDirectory = async (directory: string): Promise<RawDocument[]> => {
    let info: Deno.FileInfo;
    try {
        info = await Deno.stat(directory);
    } catch {
        throw new Error(`Model directory "${directory}" does not exist.`);
    }
    if (!info.isDirectory) {
        throw new Error(`Model directory "${directory}" does not exist.`);
    }

    const files: string[] = [];
    await collectYamlFiles(directory, files);
    files.sort();

    const documents: RawDocument[] = [];
    const refused: string[] = [];
    for (const file of files) {
        for (const raw of splitDocuments(await Deno.readTextFile(file))) {
            const relative = file.slice(directory.length + 1);
            const document = parseMapping(raw, relative);
            if (Object.keys(document).length === 0) continue;
            // R15-68: names become code, keys and paths; this runs with or without the external lint.
            refused.push(...nameFindings(document, relative));
            Object.defineProperty(document, SOURCE_FILE, { value: relative, enumerable: false });
            documents.push(document);
        }
    }
    if (refused.length > 0) throw new Error(refused.join('\n'));

    return documents;
};

const collectYamlFiles = async (directory: string, files: string[]): Promise<void> => {
    for await (const entry of Deno.readDir(directory)) {
        const path = `${directory}/${entry.name}`;
        if (entry.isDirectory) {
            await collectYamlFiles(path, files);
        } else if (entry.isFile && /\.(esdm\.ya?ml|ya?ml)$/.test(entry.name)) {
            files.push(path);
        }
    }
};

const splitDocuments = (content: string): string[] =>
    content
        .split(/^---[^\S\n]*$/m)
        .map((part) => part.trim())
        .filter((part) => part !== '');
