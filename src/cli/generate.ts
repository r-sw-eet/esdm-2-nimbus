import { parseArgs } from '@std/cli';
import { parse } from '@std/yaml';
import { GeneratedProject } from '../adapter/adapter.ts';
import { AdapterRegistry } from '../adapter/registry.ts';
import { FeelError, parseFeel, validateFeel } from '../feel/feel.ts';
import { parseMapping, validateMapping } from '../feel/mapping.ts';
import { EsdmLinter, LintResult } from '../lint/esdmLinter.ts';
import { stateMachineRuleErrors } from '../lint/stateMachineRules.ts';
import { planBoundary } from '../model/boundaryPlan.ts';
import { planProcessManager } from '../model/pmPlan.ts';
import { loadWiring, planWiring } from '../model/wiring.ts';
import { planQuery } from '../model/queryPlan.ts';
import { loadDirectory } from '../model/documentLoader.ts';
import { createModel } from '../model/modelFactory.ts';
import type { Model } from '../model/types.ts';

/**
 * `generate <app-dir>` — read the app's `esdmgen.yaml`, parse its ESDM model
 * and emit a project with the chosen target adapter.
 */
export const runGenerate = async (args: string[]): Promise<number> => {
    const flags = parseArgs(args, {
        string: ['target', 'model', 'out', 'wiring'],
        boolean: ['skip-lint', 'strict'],
        alias: { t: 'target', m: 'model', o: 'out', w: 'wiring' },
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
    // --skip-lint skips only the external esdm lint; the generator's own gates below always run.
    if (!flags['skip-lint'] && !(await lint(modelDir, strict))) {
        return 1;
    }

    console.log(`\nGenerating "${target}" from ${modelDir}\n`);

    const documents = await loadDirectory(modelDir);
    const model = createModel(documents);
    const wiringFlag = flags.wiring ?? config['wiring'];
    model.wiring = await loadWiring(modelDir, wiringFlag == null ? null : resolve(appDir, String(wiringFlag)));

    if (!validateModelFeel(model)) {
        return 1;
    }

    if (!validateStateMachines(model, strict)) {
        return 1;
    }

    if (!validateFeatureScenarios(model)) {
        return 1;
    }

    if (!validateReactionMappings(model)) {
        return 1;
    }

    if (!validateQueries(model)) {
        return 1;
    }

    if (!validateBoundaries(model, strict)) {
        return 1;
    }

    if (!validateProcessManagers(model, strict)) {
        return 1;
    }

    if (!validateWiring(model)) {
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
 * State machine gate (proposal 0001): reachability, coverage and determinism over every
 * resolved machine, beside the reference checks the factory already implied. `esdm lint`
 * sees raw files only, so the generator owns this rule set.
 */
const validateStateMachines = (model: Model, strict: boolean): boolean => {
    const errors: string[] = [];
    const warnings: string[] = [];
    for (const aggregate of model.aggregates()) {
        if (aggregate.stateMachine === null) continue;
        for (const finding of stateMachineRuleErrors(aggregate, aggregate.stateMachine)) {
            if (finding.includes('0001 warning')) {
                warnings.push(finding.replace('0001 warning ', ''));
            } else {
                errors.push(finding.replace('0001 error ', ''));
            }
        }
    }
    for (const warning of warnings) {
        if (strict) errors.push(warning);
        else console.log(`  warning ${warning}`);
    }
    if (errors.length === 0) {
        return true;
    }
    console.log('\nAggregate state machine validation\n');
    for (const machineError of errors) {
        console.log(`  error ${machineError}`);
    }
    error('Aggregate state machines are invalid - aborting before generation.');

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
 * Query gate (proposals 0008 and 0009): constraints must be selectors over the row and the
 * parameters, sort values name required fields, and the search annotations keep their form.
 */
const validateQueries = (model: Model): boolean => {
    const errors: string[] = [];
    const warnings: string[] = [];
    for (const context of model.boundedContexts) {
        for (const query of context.queries) {
            const readModel = context.readModel(query.readModel);
            if (readModel === null) {
                continue;
            }
            const result = planQuery(query, readModel, readModel.columns.fields[0]?.name ?? 'id');
            errors.push(...result.errors);
            warnings.push(...result.warnings);
        }
    }
    for (const warning of [...new Set(warnings)]) {
        console.log(`  warning ${warning}`);
    }
    if (errors.length === 0) {
        return true;
    }
    console.log('\nQuery validation\n');
    for (const queryError of [...new Set(errors)]) {
        console.log(`  error ${queryError}`);
    }
    error('Query parameters or search settings are invalid - aborting before generation.');

    return false;
};

/** Wiring gate (proposal 0010): the catalog and the wiring files cannot drift apart silently. */
const validateWiring = (model: Model): boolean => {
    const { errors, warnings } = planWiring(model);
    for (const warning of warnings) {
        console.log(`  warning ${warning}`);
    }
    if (errors.length === 0) {
        return true;
    }
    console.log('\nExternal system wiring\n');
    for (const wiringError of errors) {
        console.log(`  error ${wiringError}`);
    }
    error('The wiring files are invalid - aborting before generation.');

    return false;
};

/** Process manager gate (proposal 0006); strict turns a prose process manager into an error. */
const validateProcessManagers = (model: Model, strict: boolean): boolean => {
    const errors: string[] = [];
    for (const pm of model.processManagers) {
        const result = planProcessManager(pm, model);
        errors.push(...result.errors);
        for (const warning of result.warnings) {
            if (strict && warning.includes('prose')) errors.push(warning);
            else console.log(`  warning ${warning}`);
        }
    }
    if (errors.length === 0) {
        return true;
    }
    console.log('\nProcess manager validation\n');
    for (const pmError of errors) {
        console.log(`  error ${pmError}`);
    }
    error('Process managers are invalid - aborting before generation.');

    return false;
};

/** Boundary gate (proposal 0007): selectors, invariant rules and keys; strict turns a prose boundary into an error. */
const validateBoundaries = (model: Model, strict: boolean): boolean => {
    const errors: string[] = [];
    for (const boundary of model.boundaries) {
        const result = planBoundary(boundary, model);
        errors.push(...result.errors);
        for (const warning of result.warnings) {
            if (strict && warning.includes('prose')) errors.push(warning);
            else console.log(`  warning ${warning}`);
        }
    }
    if (errors.length === 0) {
        return true;
    }
    console.log('\nBoundary validation\n');
    for (const boundaryError of errors) {
        console.log(`  error ${boundaryError}`);
    }
    error('Dynamic consistency boundaries are invalid - aborting before generation.');

    return false;
};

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
        const fields = [...event.data];
        const types = Object.fromEntries(fields.map((f) => [f.name, f.jsonType]));
        for (const err of validateMapping(mapping, fields.map((f) => f.name), types)) {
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
