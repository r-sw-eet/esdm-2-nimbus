// `modules.json` (1001 section 5): which emitted files hold each module of the map and the names an operator sees.

import type { Model } from '../../model/types.ts';
import { camel, snake } from '../../support/str.ts';
import { BLUEPRINT_VERSION, GENERATOR_VERSION } from '../../version.ts';
import type { SubscriptionSpec } from './nimbusAdapter.ts';
import { activeParts, v05On, v06On } from './parts.ts';

type Concern =
    | 'always'
    | 'boundary'
    | 'process'
    | 'external'
    | 'search'
    | 'auth'
    | 'signIn'
    | 'access'
    | 'rowRules'
    | 'personal'
    | 'personalStore'
    | 'secrets'
    | 'files'
    | 'flags'
    | 'customFields';

/** The 0.4 concerns: held when the app has the file that carries them. */
const FILE_CONCERNS: [Concern, string][] = [
    ['auth', 'src/shared/gate.ts'],
    ['signIn', 'src/shared/signIn.ts'],
    ['access', 'src/shared/access.ts'],
    ['rowRules', 'src/shared/rowRules.ts'],
    ['personal', 'src/shared/personal.ts'],
    ['personalStore', 'src/eventstore/personalStore.ts'],
    ['secrets', 'src/eventstore/secrets.ts'],
    ['files', 'src/shared/files.ts'],
    ['flags', 'src/shared/flags.ts'],
    ['customFields', 'src/shared/customFields.ts'],
];

// 1001 section 2 as data: per module its neutral function names and the concern that requires each.
const MAP: { id: string; functions: Record<string, Concern> }[] = [
    {
        id: 'store',
        functions: {
            load: 'always',
            append: 'always',
            observe: 'always',
            head: 'always',
            query: 'boundary',
            probe: 'always',
            recent: 'always',
            classify: 'always',
        },
    },
    {
        id: 'write',
        functions: {
            create: 'always',
            mutate: 'always',
            mutate_checked: 'boundary',
            backoff: 'always',
            assert_safe_id: 'always',
            minted_id: 'always',
            replayed: 'always',
        },
    },
    {
        id: 'aggregate.<aggregate>',
        functions: {
            evolve: 'always',
            fold: 'always',
            admit: 'always',
            subject: 'always',
            'decide_<command>': 'always',
            'run_<command>': 'always',
        },
    },
    {
        id: 'errors',
        functions: {
            subject_not_pristine: 'always',
            concurrency_conflict: 'always',
            concurrent_write: 'boundary',
            illegal_transition: 'always',
            guard_violation: 'always',
            invariant_violation: 'boundary',
            invalid_id: 'always',
            invalid_input: 'always',
            is_transient: 'always',
            is_refusal: 'always',
            is_misconfigured: 'always',
            to_http: 'always',
        },
    },
    {
        id: 'failure',
        functions: {
            classify: 'always',
            delay: 'always',
            handle_or_halt: 'always',
            value_or_halt: 'always',
            read_or_halt: 'always',
        },
    },
    {
        id: 'registry',
        functions: {
            register: 'always',
            retrying: 'always',
            passed: 'always',
            failed: 'always',
            halt: 'always',
            halt_process: 'always',
            retry: 'always',
            skip: 'always',
            statuses: 'always',
            halted: 'always',
            halted_processes: 'always',
            degraded: 'always',
        },
    },
    { id: 'cursor', functions: { load: 'always', save: 'always', ensure: 'always', carry_over: 'always' } },
    {
        id: 'subscription',
        functions: { run: 'always', 'window.admit': 'always', 'window.done': 'always', 'lanes.queue': 'always' },
    },
    { id: 'reaction', functions: { causation_id: 'always', minted_id: 'always' } },
    { id: 'policy.<policy>', functions: { 'key_<policy>': 'always', 'on_<policy>': 'always' } },
    {
        id: 'process',
        functions: {
            key: 'process',
            on_event: 'process',
            on_timer: 'process',
            outbox_id: 'process',
            handle: 'process',
            commit: 'process',
            dispatch: 'process',
            tick: 'process',
            park: 'process',
            retry_instance: 'process',
            skip_instance: 'process',
            halted_instances: 'process',
        },
    },
    { id: 'projection.<read_model>', functions: { 'key_<read_model>': 'always', 'project_<read_model>': 'always' } },
    {
        id: 'rows',
        functions: {
            upsert: 'always',
            delete: 'always',
            find: 'always',
            page: 'always',
            distinct: 'always',
            candidates: 'search',
            ensure_indexes: 'always',
        },
    },
    {
        id: 'query',
        functions: {
            parse_params: 'always',
            run: 'always',
            reindex: 'always',
            words: 'always',
            sort_copy: 'always',
            stem: 'search',
            osa_distance: 'search',
            distance_m: 'search',
        },
    },
    { id: 'boundary', functions: { plan: 'boundary', check: 'boundary', guard: 'boundary', refuse: 'boundary' } },
    {
        id: 'app',
        functions: {
            main: 'always',
            probe_stores: 'always',
            health: 'always',
            health_subscriptions: 'always',
            dev_catalog: 'always',
            dev_bpmn: 'always',
            dev_events: 'always',
            ops_status: 'always',
            ops_retry: 'always',
            ops_skip: 'always',
            ops_retry_instance: 'always',
            ops_skip_instance: 'always',
            send: 'external',
            run_effects: 'external',
            signature_ok: 'external',
            fingerprint: 'external',
            seen: 'external',
            remember: 'external',
            start_flags: 'flags',
            is_on: 'flags',
            flags_ready: 'flags',
            flag_gate: 'flags',
        },
    },
    // R15-55: the modules of 0.4.
    {
        id: 'auth',
        functions: {
            gate: 'auth',
            bearer: 'auth',
            caller_of_token: 'auth',
            prepare_auth: 'auth',
            auth_ready: 'auth',
            private_answer: 'auth',
            verify_jwt: 'auth',
            map_claims: 'auth',
            caller_of: 'auth',
            caller_meta: 'auth',
            sign_in_router: 'signIn',
            prepare_sign_in: 'signIn',
            argon_hash: 'signIn',
            argon_verify: 'signIn',
        },
    },
    {
        id: 'access',
        functions: { permit: 'access', stamped: 'access', row_constraint: 'rowRules', rows_when: 'rowRules' },
    },
    {
        id: 'personal',
        functions: {
            join_personal: 'personal',
            read_chains: 'personal',
            split: 'personalStore',
            chain_of: 'personalStore',
            erase_forgotten: 'personalStore',
            prepare_personal: 'personalStore',
        },
    },
    {
        id: 'secrets',
        functions: { seal: 'secrets', open: 'secrets', matches: 'secrets', check_secrets_key: 'secrets' },
    },
    {
        id: 'files',
        functions: {
            multipart_body: 'files',
            sniff: 'files',
            sniffed: 'files',
            store_pending: 'files',
            keep_pending: 'files',
            drop_pending: 'files',
            with_files: 'files',
            sweep_pending: 'files',
            start_file_sweep: 'files',
            forget_files: 'files',
            file_answer: 'files',
        },
    },
    {
        id: 'customFields',
        functions: {
            use_custom_field_definitions: 'customFields',
            feed_index: 'customFields',
            rebuild_index: 'customFields',
            custom_request: 'customFields',
        },
    },
    { id: 'openapi', functions: {} },
];

/** R16-63: the modules of 0.5, each with the files that may hold it and its neutral function names. */
const MODULES_05: { id: string; files: string[]; functions: string[] }[] = [
    {
        id: 'rateLimit',
        files: ['src/limits.ts', 'src/shared/rateLimit.ts', 'src/shared/rateSettings.ts'],
        functions: ['install_limits', 'check_limits', 'rate_check', 'take_tokens', 'limit_of', 'parse_rate_settings'],
    },
    {
        id: 'framing',
        files: ['src/shared/framing.ts'],
        functions: ['apply_framing', 'frame_ancestors', 'api_csp', 'file_csp'],
    },
    {
        id: 'challenge',
        files: ['src/shared/challenge.ts'],
        functions: [
            'make_challenge',
            'check_solution',
            'challenge_check',
            'challenge_route',
            'check_challenge_settings',
        ],
    },
    {
        id: 'keyRing',
        files: ['src/eventstore/secrets.ts', 'src/eventstore/opsKeyRing.ts'],
        functions: [
            'ring',
            'key_id_of',
            'current_key_id',
            'check_secrets_key',
            'rekey',
            'export_forgotten',
            'import_forgotten',
        ],
    },
    {
        id: 'audit',
        files: [
            'src/auditModel.ts',
            'src/shared/audit.ts',
            'src/eventstore/auditIndex.ts',
            'src/eventstore/opsAudit.ts',
        ],
        functions: ['audit_routes', 'record_door', 'caller_door', 'prepare_audit_index', 'rebuild_audit_index'],
    },
    {
        id: 'factor',
        files: ['src/shared/factor.ts', 'src/shared/factorGate.ts', 'src/system/accountLock.ts'],
        functions: ['token_factor', 'factor_passes', 'factor_check', 'totp_code', 'matching_steps', 'otpauth_uri'],
    },
    {
        id: 'passkeys',
        files: ['src/shared/passkeys.ts', 'src/shared/webauthn.ts'],
        functions: ['passkey_router', 'check_passkey_origins', 'verify_registration', 'verify_assertion'],
    },
    {
        id: 'tokenEnd',
        files: ['src/eventstore/tokenEnd.ts', 'src/eventstore/opsTokenEnd.ts'],
        functions: ['prepare_token_end', 'not_before_check', 'end_tokens', 'back_channel_logout', 'ops_token_end'],
    },
    {
        id: 'fileScan',
        files: ['src/shared/fileScan.ts'],
        functions: ['setup_uploads', 'scan_parts', 'file_headers', 'uploads_health'],
    },
    { id: 'sbom', files: ['sbom.cdx.json', 'ops/sbom.ts', 'ops/audit.ts', 'security-waivers.yaml'], functions: [] },
    {
        id: 'prodSetup',
        files: [
            'compose.prod.yaml',
            'Caddyfile',
            'ops/backup.sh',
            'ops/restore-test.sh',
            'ops/mongo-init.js',
            'ops/clamd.conf',
            'ops/caddy.Dockerfile',
            'ops/crowdsec-acquis.yaml',
            'ops/caddy/off.caddy',
            'ops/caddy/off-global.caddy',
            'ops/caddy/crowdsec.caddy',
            'ops/caddy/crowdsec-global.caddy',
            'ops/caddy/ratelimit.caddy',
            'ops/caddy/waf.caddy',
        ],
        functions: [],
    },
];

/** R17-2: the module ids of 0.6, M35 to M51, in the order of the module table. */
export const MODULES_06 = [
    'schedule',
    'mailTemplate',
    'notifications',
    'webPush',
    'chatTargets',
    'webhooks',
    'stream',
    'telemetry',
    'versions',
    'jobs',
    'cells',
    'exports',
    'personalExport',
    'imports',
    'hostAuth',
    'customStubs',
    'mcp',
] as const;

/** Whether the app uses a module of 0.5: its part is on; framing is in every app with a 0.5 part (A6). */
const usesModule05 = (id: string): boolean =>
    id === 'framing' ? v05On() : activeParts().some((part) => part.moduleNames.includes(id));

/** Byte order: the file never depends on the locale or on the order things were added in. */
const byBytes = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sorted = (values: Iterable<string>): string[] => [...new Set(values)].sort(byBytes);

/** The camel-case symbol of a neutral name; `window.admit` is a method of the type `Window`. */
const symbolOf = (neutral: string): string => {
    if (neutral.includes('.')) {
        const [type, method] = neutral.split('.', 2);
        const typeName = camel(type);
        return typeName.charAt(0).toUpperCase() + typeName.slice(1) + '.' + camel(method);
    }
    return camel(neutral);
};

export interface ModulesInput {
    model: Model;
    appName: string;
    target: string;
    eventStore: 'eventsourcingdb' | 'postgresql';
    files: Map<string, string>;
    subscriptions: SubscriptionSpec[];
}

/** The model section of 1001 section 5, every list in byte order. */
const modelSection = (model: Model) => {
    const contexts = model.boundedContexts;
    const commandsOf = new Map<string, string[]>();
    for (const aggregate of model.aggregates()) {
        commandsOf.set(aggregate.name, [
            ...(commandsOf.get(aggregate.name) ?? []),
            ...aggregate.commands.map((c) => c.name),
        ]);
    }
    const readModels = new Map<string, boolean>();
    for (const rm of contexts.flatMap((c) => c.readModels)) {
        readModels.set(rm.name, (readModels.get(rm.name) ?? false) || rm.paradigm === 'search-index');
    }
    return {
        aggregates: sorted(commandsOf.keys()).map((name) => ({ name, commands: sorted(commandsOf.get(name)!) })),
        readModels: sorted(readModels.keys()).map((name) => ({ name, search: readModels.get(name)! })),
        policies: sorted(model.policies.map((p) => p.name)),
        processManagers: sorted(model.processManagers.map((p) => p.name)),
        eventHandlers: sorted(model.eventHandlers.map((h) => h.name)),
        boundaries: sorted(model.boundaries.map((b) => b.name)),
        externalSystems: sorted(model.externalSystems.map((s) => s.name)),
    };
};

export const modulesJson = (input: ModulesInput): string => {
    const model = modelSection(input.model);
    const held = new Set<Concern>(['always']);
    if (model.processManagers.length > 0) held.add('process');
    if (model.boundaries.length > 0) held.add('boundary');
    if (model.externalSystems.length > 0) held.add('external');
    if (model.readModels.some((rm) => rm.search)) held.add('search');
    for (const [concern, file] of FILE_CONCERNS) if (input.files.has(file)) held.add(concern);

    const paths = sorted(input.files.keys());
    const under = (prefix: string) => paths.filter((p) => p.startsWith(prefix) && p.endsWith('.ts'));
    const present = (...candidates: string[]) => candidates.filter((p) => input.files.has(p)).sort(byBytes);

    const fixedFiles: Record<string, string[]> = {
        store: under('src/eventstore/'),
        write: present('src/write/decide.ts', 'src/write/boundaryStore.ts'),
        errors: present('src/shared/errors.ts'),
        failure: present('src/shared/failure.ts'),
        registry: present('src/shared/registry.ts'),
        cursor: present('src/shared/cursor.ts'),
        subscription: present('src/shared/subscription.ts'),
        reaction: present('src/shared/reaction.ts'),
        process: under('src/process/'),
        rows: present('src/shared/rows.ts', 'src/mongodb.ts'),
        query: present('src/shared/query.ts'),
        boundary: present('src/write/boundaries.ts', 'src/write/boundaryStore.ts'),
        app: present(
            'src/main.ts',
            'src/http.ts',
            'src/shared/boot.ts',
            'src/dev/http.ts',
            'src/ops.ts',
            'src/external/runtime.ts',
            'src/external/routes.ts',
            'src/shared/flags.ts',
            'src/flags.ts',
        ),
        auth: present(
            'src/auth.ts',
            'src/shared/argon.ts',
            'src/shared/caller.ts',
            'src/shared/gate.ts',
            'src/shared/signIn.ts',
            'src/shared/signInStore.ts',
            'src/shared/token.ts',
        ),
        access: present('src/shared/access.ts', 'src/shared/rowRules.ts'),
        personal: present('src/shared/personal.ts', 'src/eventstore/personalStore.ts', 'src/eventstore/classes.ts'),
        secrets: present('src/eventstore/secrets.ts'),
        files: input.files.has('src/shared/files.ts')
            ? present('src/shared/files.ts', 'src/files.ts', 'src/write/body.ts')
            : [],
        customFields: present('src/shared/customFields.ts'),
        openapi: present('openapi.json', 'src/openapi.ts'),
    };

    const modules: Record<string, { files: string[]; functions: Record<string, string> }> = {};
    const entry = (id: string, files: string[], functions: Record<string, Concern>) => {
        const listed: Record<string, string> = {};
        for (const [neutral, concern] of Object.entries(functions)) {
            if (held.has(concern)) listed[neutral] = symbolOf(neutral);
        }
        modules[id] = { files, functions: listed };
    };
    for (const { id, functions } of MAP) {
        if (id === 'aggregate.<aggregate>') {
            for (const aggregate of model.aggregates) {
                const funcs: Record<string, Concern> = {};
                for (const [name, concern] of Object.entries(functions)) {
                    if (!name.includes('<command>')) funcs[name] = concern;
                    else {for (const command of aggregate.commands) {
                            funcs[name.replace('<command>', snake(command))] = concern;
                        }}
                }
                const base = paths.filter((p) => new RegExp('^src/write/[^/]+/' + aggregate.name + '/').test(p));
                entry('aggregate.' + aggregate.name, base, funcs);
            }
        } else if (id === 'policy.<policy>') {
            for (const policy of model.policies) {
                const funcs = Object.fromEntries(
                    Object.entries(functions).map(([n, c]) => [n.replace('<policy>', snake(policy)), c]),
                );
                entry('policy.' + policy, present('src/policies/' + camel(policy) + '.policy.ts'), funcs);
            }
        } else if (id === 'projection.<read_model>') {
            for (const { name } of model.readModels) {
                const funcs = Object.fromEntries(
                    Object.entries(functions).map(([n, c]) => [n.replace('<read_model>', snake(name)), c]),
                );
                const file = '/projections/' + camel(name) + '.projection.ts';
                entry('projection.' + name, paths.filter((p) => p.startsWith('src/read/') && p.endsWith(file)), funcs);
            }
        } else {
            entry(id, fixedFiles[id], functions);
        }
    }

    // R16-63: a module of 0.5 the app does not use has no files and no functions, the shape of 1001 (decision G1); a
    // function is listed only where one of the module's files exports it.
    const modules05: Record<string, { files: string[]; functions: Record<string, string> }> = {};
    for (const { id, files, functions } of MODULES_05) {
        const held = present(...files);
        if (!usesModule05(id) || held.length === 0) {
            modules05[id] = { files: [], functions: {} };
            continue;
        }
        const listed: Record<string, string> = {};
        for (const neutral of functions) {
            const symbol = symbolOf(neutral);
            const exported = new RegExp(`export (const|async function|function|class) ${symbol}\\b`);
            if (held.some((file) => exported.test(input.files.get(file) ?? ''))) listed[neutral] = symbol;
        }
        modules05[id] = { files: held, functions: listed };
    }

    // R17-2: the seventeen modules of 0.6, `false` where the app does not use one; only in an app with a 0.6 part
    // until the module map of 1001 knows them.
    const modules06: Record<string, false | { files: string[]; functions: Record<string, string> }> = {};
    for (const id of v06On() ? MODULES_06 : []) {
        const parts = activeParts().filter((part) => part.release === '0.6' && part.moduleNames.includes(id));
        modules06[id] = parts.length === 0
            ? false
            : { files: present(...parts.flatMap((part) => part.moduleFiles?.(input.model)[id] ?? [])), functions: {} };
    }

    const perItem = (items: string[], template: (s: string) => string) =>
        Object.fromEntries(items.map((item) => [item, template(snake(item))]));
    const names: Record<string, unknown> = {
        subscriptions: input.subscriptions.map(({ id, kind, item, start }) => ({ id, kind, item, start })),
        collections: {
            subscriptions: 'subscriptions',
            inboundCalls: 'inbound_calls',
            rows: perItem(model.readModels.map((rm) => rm.name), (s) => 'rm_' + s),
            processInstances: perItem(model.processManagers, (s) => 'pm_' + s),
            processInbox: perItem(model.processManagers, (s) => 'pm_' + s + '_inbox'),
        },
        roles: ['api', 'worker', 'all'],
        services: ['eventstore', 'readstore', 'api', 'worker'],
        ops: ['status', 'retry', 'skip', 'retry-instance', 'skip-instance'],
        healthStatus: ['httpApi', 'eventStore', 'readStore', 'subscriptions', 'processes', 'worker'],
    };
    if (input.eventStore === 'postgresql') {
        names.eventStore = { table: 'eventstore', appendLock: 4711, notifyChannel: 'eventstore' };
    }

    return JSON.stringify(
        {
            format: 'esdm-extensions.io/modules/v1',
            generator: 'esdm-2-nimbus',
            generatorVersion: GENERATOR_VERSION,
            blueprint: BLUEPRINT_VERSION,
            target: input.target,
            language: 'typescript',
            eventStore: input.eventStore,
            readStore: 'mongodb',
            app: input.appName,
            model,
            modules: { ...modules, ...modules05, ...modules06 },
            names,
        },
        null,
        2,
    ) + '\n';
};
