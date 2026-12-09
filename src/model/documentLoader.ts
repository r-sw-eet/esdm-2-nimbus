import { parse } from '@std/yaml';

export type RawDocument = Record<string, unknown>;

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
    for (const file of files) {
        for (const raw of splitDocuments(await Deno.readTextFile(file))) {
            const document = parseMapping(raw, file.slice(directory.length + 1));
            if (Object.keys(document).length > 0) documents.push(document);
        }
    }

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
