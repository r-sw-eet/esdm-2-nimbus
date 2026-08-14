import { parseArgs } from '@std/cli';
import { parse } from '@std/yaml';
import { GeneratedProject } from '../adapter/adapter.ts';
import { AdapterRegistry } from '../adapter/registry.ts';
import { FeelError, parseFeel, validateFeel } from '../feel/feel.ts';
import { parseMapping, validateMapping } from '../feel/mapping.ts';
import { EsdmLinter, LintResult } from '../lint/esdmLinter.ts';
import { loadDirectory } from '../model/documentLoader.ts';
import { createModel } from '../model/modelFactory.ts';
import type { Model } from '../model/types.ts';

/**
 * `generate <app-dir>` — read the app's `esdmgen.yaml`, parse its ESDM model
 * and emit a project with the chosen target adapter.
 */
export const runGenerate = async (args: string[]): Promise<number> => {
    const flags = parseArgs(args, {
        string: ['target', 'model', 'out'],
        boolean: ['skip-lint', 'strict'],
        alias: { t: 'target', m: 'model', o: 'out' },
    });

    const appDir = String(flags._[0] ?? '.').replace(/\/+$/, '');

    let config: Record<string, unknown> = {};
    const configPath = `${appDir}/esdmgen.yaml`;
    try {
        const parsed = parse(await Deno.readTextFile(configPath));
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            config = parsed as Record<string, unknown>;
        }
    } catch {
        // no esdmgen.yaml — flags must carry the configuration
    }

    const target = String(flags.target ?? config['target'] ?? '');
    const modelDir = resolve(appDir, String(flags.model ?? config['model'] ?? 'model'));
    let outDir = resolve(appDir, String(flags.out ?? config['out'] ?? 'generated'));
    const options = (config['options'] ?? {}) as Record<string, unknown>;

    if (target === '') {
        error('No target adapter given (set `target:` in esdmgen.yaml or pass --target).');

        return 1;
    }

    const lintConfig = (config['lint'] ?? {}) as Record<string, unknown>;
    const strict = Boolean(flags.strict || (lintConfig['strict'] ?? false));
    if (!flags['skip-lint'] && !(await lint(modelDir, strict))) {
        return 1;
    }

    console.log(`\nGenerating "${target}" from ${modelDir}\n`);

    const documents = await loadDirectory(modelDir);
    const model = createModel(documents);

    if (!flags['skip-lint'] && !validateModelFeel(model)) {
        return 1;
    }

    if (!flags['skip-lint'] && !validateFeatureScenarios(model)) {
        return 1;
    }

    if (!flags['skip-lint'] && !validateReactionMappings(model)) {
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

/**
 * Model-aware FEEL gate (proposal 0002): parse every state-machine guard
 * expression and bind its identifiers to real aggregate fields. Runs after
 * parse and before generation, complementing the structural `esdm lint`.
 */
const validateModelFeel = (model: Model): boolean => {
    const errors: string[] = [];
    for (const aggregate of model.aggregates()) {
        if (aggregate.stateMachine === null) {
            continue;
        }
        const allowed = aggregate.state.fields.map((field) => field.name);
        allowed.push('status');
        // The arithmetic gate needs the declared types, which the binder never had.
        const types = Object.fromEntries(aggregate.state.fields.map((field) => [field.name, field.jsonType]));

        for (const admit of aggregate.stateMachine.admits) {
            if (admit.when === null || admit.when === '') {
                continue;
            }
            try {
                for (const bindError of validateFeel(parseFeel(admit.when), allowed, types)) {
                    errors.push(`${admit.command}.when "${admit.when}": ${bindError}`);
                }
            } catch (e) {
                if (!(e instanceof FeelError)) {
                    throw e;
                }
                errors.push(`${admit.command}.when "${admit.when}": ${e.message}`);
            }
        }
    }

    if (errors.length === 0) {
        return true;
    }

    console.log('\nFEEL validation\n');
    for (const feelError of errors) {
        console.log(`  error ${feelError}`);
    }
    error('FEEL guard expressions are invalid — aborting before generation.');

    return false;
};

/**
 * GWT consistency gate: a command emits exactly the events it `publishes`, so a
 * feature scenario's `then` events must all be published by the triggering
 * command. A scenario that declares a further event (a cascade) is an internally
 * inconsistent model - cascades belong in a `policy` (event -> command), not in
 * the command's own outcome. Catches the class of stale scenario that otherwise
 * only surfaces as a cryptic emitted-test failure.
 */
/**
 * Reaction mapping gate (proposal 0005): a policy's `esdm-extensions.io/mapping` may assign only
 * fields the emitted command declares, must produce every required one, and its expressions bind
 * against the handled event's payload.
 */
const validateReactionMappings = (model: Model): boolean => {
    const errors: string[] = [];
    for (const policy of model.policies) {
        if (policy.mapping === '') {
            continue;
        }
        const handled = model.aggregate(policy.handleContext, policy.handleAggregate);
        const emitting = model.aggregate(policy.emitContext, policy.emitAggregate);
        if (handled === null || emitting === null) {
            continue;
        }
        const event = handled.event(policy.handleEvent);
        const command = emitting.commands.find((c) => c.name === policy.emitCommand);
        if (event === null || command === undefined) {
            continue;
        }

        let mapping;
        try {
            mapping = parseMapping(policy.mapping);
        } catch (e) {
            errors.push(`${policy.name}: ${e instanceof Error ? e.message : String(e)}`);
            continue;
        }

        const declared = [...command.data].map((f) => f.name);
        for (const key of mapping.keys()) {
            if (!declared.includes(key) && key !== emitting.identityField) {
                errors.push(
                    `${policy.name}: "${key}" is not a field of command "${command.name}" (declared: ${
                        declared.join(', ') || 'nothing'
                    })`,
                );
            }
        }
        for (const field of command.data) {
            if (field.required && !mapping.has(field.name)) {
                errors.push(
                    `${policy.name}: required field "${field.name}" of command "${command.name}" is not assigned by the mapping`,
                );
            }
        }
        for (const err of validateMapping(mapping, [...event.data].map((f) => f.name))) {
            errors.push(`${policy.name}: ${err}`);
        }
    }

    if (errors.length === 0) {
        return true;
    }

    console.log('\nReaction mapping validation\n');
    for (const finding of errors) {
        console.log(`  error ${finding}`);
    }
    error('Reaction mappings are invalid — aborting before generation.');

    return false;
};

const validateFeatureScenarios = (model: Model): boolean => {
    const errors: string[] = [];
    for (const feature of model.features) {
        const aggregate = model.aggregate(feature.boundedContext, feature.aggregate);
        if (aggregate === null) {
            continue;
        }
        for (const scenario of feature.scenarios) {
            if (scenario.isRejection()) {
                continue;
            }
            const command = aggregate.commands.find((c) => c.name === scenario.commandName);
            if (command === undefined) {
                continue;
            }
            for (const ex of scenario.thenEvents) {
                if (!command.publishes.includes(ex.event)) {
                    const published = command.publishes.join(', ') || 'nothing';
                    errors.push(
                        `${feature.name}/${scenario.name}: then-event "${ex.event}" is not published by "${command.name}" (publishes: ${published}). A command emits only the events it publishes; model a cascade as a policy (event -> command).`,
                    );
                }
            }
        }
    }

    if (errors.length === 0) {
        return true;
    }

    console.log('\nFeature scenario validation\n');
    for (const finding of errors) {
        console.log(`  error ${finding}`);
    }
    error('Feature scenarios declare events their command does not publish — aborting before generation.');

    return false;
};

const resolve = (appDir: string, path: string): string => (path.startsWith('/') ? path : `${appDir}/${path}`);

const error = (message: string): void => {
    console.error(`\n[ERROR] ${message}`);
};
