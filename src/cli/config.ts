import { parseMapping } from '../model/documentLoader.ts';
import type { Findings } from '../model/types.ts';

type Config = Record<string, unknown>;

const isMapping = (value: unknown): value is Config =>
    value !== null && typeof value === 'object' && !Array.isArray(value);

/** Every key the family knows, with the keys below it; an option of another generator is not unknown. */
const KNOWN: Record<string, string[]> = {
    '': ['target', 'model', 'out', 'wiring', 'auth', 'lint', 'options'],
    'lint': ['strict'],
    'options': ['appName', 'source', 'namespace', 'basePackage', 'rules', 'reactions', 'flags', 'telemetry', 'mcp'],
    'options.rules': ['lang'],
};

/** Reads the `esdmgen.yaml` of an app; without the file the flags carry the configuration. */
export const readConfig = async (path: string): Promise<{ config: Config; findings: Findings }> => {
    const findings: Findings = { errors: [], warnings: [] };
    let text: string;
    try {
        text = await Deno.readTextFile(path);
    } catch (error) {
        if (error instanceof Deno.errors.NotFound) return { config: {}, findings };
        throw error;
    }
    const refuse = (why: string) => {
        findings.errors.push(`core: ${why}`);
        return { config: {}, findings };
    };
    let config: Config;
    try {
        config = parseMapping(text, 'esdmgen.yaml');
    } catch (error) {
        return refuse((error as Error).message);
    }

    for (const [path, known] of Object.entries(KNOWN)) {
        const value = path === '' ? config : path.split('.').reduce<unknown>(
            (at, key) => isMapping(at) ? at[key] : undefined,
            config,
        );
        if (value === undefined || value === null) continue;
        if (!isMapping(value)) return refuse(`esdmgen.yaml: \`${path}\` is not a mapping`);
        for (const key of Object.keys(value).filter((k) => !known.includes(k))) {
            findings.warnings.push(
                `core: esdmgen.yaml: nothing reads the key \`${path === '' ? key : `${path}.${key}`}\``,
            );
        }
    }
    return { config, findings };
};
