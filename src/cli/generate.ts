import { parseArgs } from '@std/cli';
import { GeneratedProject } from '../adapter/adapter.ts';
import { AdapterRegistry } from '../adapter/registry.ts';
import { EsdmLinter, LintResult } from '../lint/esdmLinter.ts';
import { readConfig } from './config.ts';
import { loadAuth, loadRateLimits } from '../model/auth.ts';
import { gateFindings } from '../model/gates.ts';
import { loadWiring } from '../model/wiring.ts';
import { loadDirectory } from '../model/documentLoader.ts';
import { createModel } from '../model/modelFactory.ts';
import type { Findings, Model } from '../model/types.ts';

/**
 * `generate <app-dir>` — read the app's `esdmgen.yaml`, parse its ESDM model
 * and emit a project with the chosen target adapter.
 */
export const runGenerate = async (args: string[]): Promise<number> => {
    const flags = parseArgs(args, {
        string: ['target', 'model', 'out', 'wiring', 'auth', 'rate-limits'],
        boolean: ['skip-lint', 'strict'],
        alias: { t: 'target', m: 'model', o: 'out', w: 'wiring' },
    });

    const appDir = String(flags._[0] ?? '.').replace(/\/+$/, '');

    const { config, findings } = await readConfig(`${appDir}/esdmgen.yaml`);
    const lintConfig = (config['lint'] ?? {}) as Record<string, unknown>;
    const strict = Boolean(flags.strict || (lintConfig['strict'] ?? false));
    if (!report(findings, strict)) {
        error('The configuration breaks a rule - aborting before generation.');

        return 1;
    }

    const target = String(flags.target ?? config['target'] ?? '');
    const modelDir = resolve(appDir, String(flags.model ?? config['model'] ?? 'model'));
    let outDir = resolve(appDir, String(flags.out ?? config['out'] ?? 'generated'));
    const options = (config['options'] ?? {}) as Record<string, unknown>;

    if (target === '') {
        error('No target adapter given (set `target:` in esdmgen.yaml or pass --target).');

        return 1;
    }

    // --skip-lint skips only the external esdm lint; the generator's own gates below always run.
    if (!flags['skip-lint'] && !(await lint(modelDir, strict))) {
        return 1;
    }

    console.log(`\nGenerating "${target}" from ${modelDir}\n`);

    const wiringFlag = flags.wiring ?? config['wiring'];
    let model: Model;
    try {
        model = createModel(await loadDirectory(modelDir), options);
        model.wiring = await loadWiring(modelDir, wiringFlag == null ? null : resolve(appDir, String(wiringFlag)));
        const authFlag = flags.auth ?? config['auth'];
        model.auth = await loadAuth(modelDir, authFlag == null ? null : resolve(appDir, String(authFlag)));
        const rateFlag = flags['rate-limits'];
        model.rateLimits = await loadRateLimits(modelDir, rateFlag == null ? null : resolve(appDir, String(rateFlag)));
    } catch (e) {
        report({ errors: [`core: ${(e as Error).message}`], warnings: [] }, strict);
        error('The model cannot be read - aborting before generation.');

        return 1;
    }

    if (!report(gateFindings(model), strict)) {
        error('The model breaks a rule - aborting before generation.');

        return 1;
    }

    let adapter;
    try {
        adapter = AdapterRegistry.withDefaults().get(target);
    } catch (e) {
        error((e as Error).message);

        return 1;
    }

    // Each stack writes into its own subdir so multiple targets never collide.
    outDir = outDir.replace(/\/+$/, '') + '/' + adapter.slug();

    // Embed the app's BPMN (if any) so a console Author tab can load it.
    options['bpmnSource'] = await readBpmnSource(appDir);

    const project: GeneratedProject = adapter.generate(model, options);
    await project.writeTo(outDir);

    for (const path of project.files().keys()) {
        console.log(` * ${path}`);
    }
    console.log(`\n[OK] Wrote ${project.files().size} files to ${outDir}`);

    return 0;
};

/** The first BPMN file under the app's `authoring/` directory, if present. */
const readBpmnSource = async (appDir: string): Promise<string> => {
    const authoring = `${appDir}/authoring`;
    const files: string[] = [];
    try {
        for await (const entry of Deno.readDir(authoring)) {
            if (entry.isFile && entry.name.endsWith('.bpmn')) {
                files.push(`${authoring}/${entry.name}`);
            }
        }
    } catch {
        return '';
    }
    files.sort();

    return files.length === 0 ? '' : await Deno.readTextFile(files[0]);
};

/**
 * Run `esdm lint` as a gate before generation. An invalid model never
 * reaches the adapter — garbage in would only mean garbage out.
 */
const lint = async (modelDir: string, strict: boolean): Promise<boolean> => {
    const linter = new EsdmLinter();
    if (!linter.isAvailable()) {
        error(`Cannot validate the model: ${linter.binaryHint()}`);

        return false;
    }

    console.log(`\nLinting model in ${modelDir}\n`);

    let result: LintResult;
    try {
        result = await linter.lint(modelDir);
    } catch (e) {
        error((e as Error).message);

        return false;
    }

    render(result);

    if (result.hasErrors()) {
        error('Model is not valid ESDM — aborting before generation.');

        return false;
    }

    if (strict && result.warnings().length > 0) {
        error('Lint warnings present and --strict is set — aborting.');

        return false;
    }

    if (result.isClean()) {
        console.log('Model passes esdm lint cleanly.');
    }

    return true;
};

const render = (result: LintResult): void => {
    for (const finding of result.findings) {
        const location = finding.location() !== '' ? ` (${finding.location()})` : '';
        console.log(`  ${finding.isError() ? 'error' : 'warning'} ${finding.message}${location} [${finding.ruleId}]`);
    }
};

/** Prints every finding as `  error <code>: ...` or `  warning <code>: ...`; with --strict a warning is an error. */
const report = (findings: Findings, strict: boolean): boolean => {
    const errors = [...findings.errors, ...(strict ? findings.warnings : [])];
    if (!strict) {
        for (const warning of findings.warnings) console.log(`  warning ${warning}`);
    }
    for (const message of errors) console.log(`  error ${message}`);

    return errors.length === 0;
};

const resolve = (appDir: string, path: string): string => (path.startsWith('/') ? path : `${appDir}/${path}`);

const error = (message: string): void => {
    console.error(`\n[ERROR] ${message}`);
};
