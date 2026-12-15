// Recurring jobs (0013, R17-4 to R17-15): a system actor with a schedule sends its command at each due time, once per
// row of its query. The part writes `src/schedules.ts` (one entry per scheduled actor, the mapping compiled), starts the
// scheduler in the worker, lists failed runs under `degraded` and serves the two dev doors.

import { FeelError, type FeelNode } from '../../../feel/feel.ts';
import { parseMapping } from '../../../feel/mapping.ts';
import { ANNOTATION } from '../../../model/marks.ts';
import { DEFAULT_MAX_PAGE_SIZE, paramSpec } from '../../../model/queryPlan.ts';
import type { Actor, Aggregate, Command, Model, Query, ReadModel } from '../../../model/types.ts';
import { camel, snake } from '../../../support/str.ts';
import { compileFeel, mappedField } from '../feelTs.ts';
import type { NimbusEventSourcingDbAdapter } from '../nimbusAdapter.ts';
import type { Part05, PartDegraded, PartLines, PartLoops } from '../parts.ts';
import { q } from '../quote.ts';
import { defaultLiteral } from '../types.ts';

/** A scheduled actor with its command, and its query when it has `runs-over`. */
export interface Scheduled {
    actor: Actor;
    schedule: string;
    aggregate: Aggregate;
    command: Command;
    query: { query: Query; readModel: ReadModel | null } | null;
    mapping: string | null;
}

const byName = <T>(all: T[], context: (item: T) => string, own: string): T[] => {
    const mine = all.filter((item) => context(item) === own);
    return all.length > 1 && mine.length === 1 ? mine : all;
};

/** The commands of the domain with one name; the actor's own context decides when the name is used twice. */
export const commandsNamed = (
    model: Model,
    name: string,
    context: string,
): { aggregate: Aggregate; command: Command }[] =>
    byName(
        model.aggregates().flatMap((aggregate) =>
            aggregate.commands.filter((c) => c.name === name).map((command) => ({ aggregate, command }))
        ),
        ({ aggregate }) => aggregate.boundedContext,
        context,
    );

/** The queries of the domain with one name; the actor's own context decides when the name is used twice. */
export const queriesNamed = (model: Model, name: string, context: string): Query[] =>
    byName(
        model.boundedContexts.flatMap((c) => c.queries.filter((query) => query.name === name)),
        (query) => query.boundedContext,
        context,
    );

/** R17-4: the actors that run a command on a schedule, in name order; an actor the lint refuses is left out. */
export const scheduledActors = (model: Model): Scheduled[] =>
    model.actors.filter((actor) => actor.scheduled && actor.type === 'system').flatMap((actor): Scheduled[] => {
        const runs = (actor.annotations[ANNOTATION.runs] ?? '').trim();
        const commands = runs === '' ? [] : commandsNamed(model, runs, actor.boundedContext);
        if (commands.length !== 1) return [];
        const over = (actor.annotations[ANNOTATION.runsOver] ?? '').trim();
        const queries = over === '' ? [] : queriesNamed(model, over, actor.boundedContext);
        if (over !== '' && queries.length !== 1) return [];
        const query = queries[0];
        return [{
            actor,
            schedule: actor.annotations[ANNOTATION.schedule].trim(),
            ...commands[0],
            query: query === undefined ? null : {
                query,
                readModel: model.boundedContexts.find((c) => c.name === query.boundedContext)?.readModel(
                    query.readModel,
                ) ?? null,
            },
            mapping: actor.annotations[ANNOTATION.mapping]?.trim() || null,
        }];
    }).sort((a, b) => (a.actor.name < b.actor.name ? -1 : a.actor.name > b.actor.name ? 1 : 0));

const FILES = ['src/shared/cron.ts', 'src/shared/scheduler.ts', 'src/shared/scheduleDev.ts', 'src/schedules.ts'];

/** The largest page of the query (R17-9): its own `pageSize` maximum, else the default of 0008. */
const largestPage = (query: Query): number => {
    const declared = query.parameters.fields.find((f) => f.name === 'pageSize');
    return declared === undefined ? DEFAULT_MAX_PAGE_SIZE : paramSpec(declared).maximum ?? DEFAULT_MAX_PAGE_SIZE;
};

/** The body of one scheduled send: the mapping over the row, or 0005's default of same-named row fields. */
const bodyLines = (entry: Scheduled): string[] => {
    const columns = entry.query?.readModel?.columns.fields ?? [];
    const isColumn = (name: string): boolean => columns.some((c) => c.name === name);
    const scope = (name: string): string | undefined =>
        isColumn(name) ? `feel.path(row, ${q(camel(name))})` : undefined;
    let mapping = new Map<string, FeelNode>();
    try {
        if (entry.mapping !== null) mapping = parseMapping(entry.mapping);
    } catch (error) {
        if (!(error instanceof FeelError)) throw error;
    }
    const value = (node: FeelNode): string => {
        try {
            return compileFeel(node, scope);
        } catch {
            return 'null';
        }
    };
    const defaults = (fields: typeof entry.command.data.fields): string[] =>
        fields.filter((f) => f.hasDefault).map((f) => camel(f.name) + ': ' + defaultLiteral(f) + ',');
    if (mapping.size > 0) {
        return [
            ...[...mapping].map(([name, node]) =>
                mappedField(camel(name), value(node), entry.command.data.field(name), camel(name)) + ','
            ),
            ...defaults(entry.command.data.fields.filter((f) => !mapping.has(f.name))),
        ];
    }
    return [
        ...entry.command.data.fields.filter((f) => isColumn(f.name)).map((field) =>
            mappedField(camel(field.name), `feel.path(row, ${q(camel(field.name))})`, field, camel(field.name)) + ','
        ),
        ...defaults(entry.command.data.fields.filter((f) => !isColumn(f.name))),
    ];
};

/** `src/schedules.ts`: one ScheduleSpec per scheduled actor. */
const schedulesTs = (model: Model, adapter: NimbusEventSourcingDbAdapter): string => {
    const imports = new Map<string, Set<string>>();
    const use = (from: string, name: string): string => {
        imports.set(from, (imports.get(from) ?? new Set()).add(name));
        return name.includes(' as ') ? name.split(' as ')[1] : name;
    };
    const writeModule = (aggregate: Aggregate, rest: string): string =>
        './' + adapter.writeBase(aggregate).slice('src/'.length) + rest;
    const specs = scheduledActors(model).flatMap((entry) => {
        const { aggregate, command } = entry;
        const commandType = use(
            writeModule(aggregate, '/core/commands/' + camel(command.name) + '.command.ts'),
            snake(command.name).toUpperCase() + '_COMMAND_TYPE',
        );
        // R17-10: the subject the command acts on, read for an event of the same causation before the send.
        const identity = aggregate.free ? null : aggregate.identityField;
        const given = identity !== null && command.data.has(identity);
        let replayed = '() => Promise.resolve(false)';
        if (identity !== null && (given || command.lifecycle === 'create')) {
            const subject = use(
                writeModule(aggregate, '/core/domain/' + camel(aggregate.name) + '.state.ts'),
                'subject as ' + camel(aggregate.boundedContext + '-' + aggregate.name) + 'Subject',
            );
            const known = use('./write/decide.ts', 'alreadyCreated');
            const key = q(camel(identity));
            const id = given
                ? `String(body[${key}] ?? '')`
                : `body[${key}] === undefined ? ${
                    use('./write/decide.ts', 'mintedId')
                }(causation) : String(body[${key}])`;
            replayed = `(body: Row, causation: string): Promise<boolean> => ${known}(${subject}(${id}), causation)`;
        }
        let query = 'null';
        if (entry.query !== null && entry.query.readModel !== null) {
            const { query: found, readModel } = entry.query;
            const context = model.boundedContexts.find((c) => c.name === found.boundedContext)!;
            const queryType = use(
                './' + adapter.readBaseFor(context, readModel).slice('src/'.length) + '/queries/' + camel(found.name) +
                    '.query.ts',
                snake(found.name).toUpperCase() + '_QUERY_TYPE',
            );
            query = `{ name: ${q(found.name)}, type: ${queryType}, pageSize: ${largestPage(found)}, key: ${
                q(camel(readModel.key))
            } }`;
        }
        const body = bodyLines(entry);
        const row = body.some((line) => line.includes('row')) ? 'row' : '_row';
        const feel = body.some((line) => line.includes('feel.')) ? 'feel' : '_feel';
        return [
            '    {',
            `        actor: ${q(entry.actor.name)},`,
            `        schedule: ${q(entry.schedule)},`,
            `        command: ${q(command.name)},`,
            `        commandType: ${commandType},`,
            `        source: ${q(adapter.source)},`,
            `        fields: [${command.data.fields.map((f) => q(camel(f.name))).join(', ')}],`,
            `        query: ${query},`,
            `        body: (${row}: Row, ${feel}: Feel): Row => ({`,
            ...body.map((line) => '            ' + line),
            '        }),',
            `        replayed: ${replayed},`,
            '    },',
        ];
    });
    return adapter.file([
        ...[...imports].map(([from, names]) => 'import { ' + [...names].sort().join(', ') + " } from '" + from + "';"),
        "import type { Feel, Row, ScheduleSpec } from './shared/scheduler.ts';",
        '',
        '/** The scheduled actors (0013), in name order. */',
        'export const SCHEDULES: readonly ScheduleSpec[] = [',
        ...specs,
        '];',
    ]);
};

const README = `## Recurring jobs

- A system actor with \`esdm-extensions.io/schedule\` sends its command at each due time, as that actor: once, or once
  per row of its \`runs-over\` query, which it reads in full before the first send. The worker role runs the schedules;
  the api role never does. A due time the app was down for is skipped, not caught up.
- A run happens once: each send carries the causation \`schedule:<actor>:<due time>:<row id>\`, so a second worker, a
  restart in a run or a repeated dev run writes no second event. One worker is enough.
- Each run ends in one log line \`scheduled <actor> <command> due=... rows=... sent=... repeated=... refused=...
  failed=...\` and in the read store collection \`_schedules\`. While the newest run of an actor has failed commands,
  \`/health\` lists \`schedule:<actor>\` under \`degraded\`.
- With \`DEV_CONSOLE=true\`, \`POST /_dev/run-schedule {actor, at}\` runs one due time at once and \`GET /_dev/schedules\`
  lists every schedule with its next due time and its last run.`;

export const schedulePart: Part05 = {
    release: '0.6',
    moduleNames: ['schedule'],
    used: (model: Model): boolean => scheduledActors(model).length > 0,
    files: (model, adapter): [string, string][] => [['src/schedules.ts', schedulesTs(model, adapter)]],
    runtime: (): [string, string][] => [
        ['cron.ts', 'src/shared/cron.ts'],
        ['scheduler.ts', 'src/shared/scheduler.ts'],
        ['scheduleDev.ts', 'src/shared/scheduleDev.ts'],
    ],
    moduleFiles: () => ({ schedule: FILES }),
    workerLoops: (): PartLoops => ({
        imports: [
            "import { startScheduler } from './shared/scheduler.ts';",
            "import { SCHEDULES } from './schedules.ts';",
        ],
        starts: ['startScheduler(SCHEDULES)'],
    }),
    degraded: (): PartDegraded => ({
        imports: [
            "import { scheduleDegraded } from './shared/scheduler.ts';",
            "import { SCHEDULES } from './schedules.ts';",
        ],
        entries: ['scheduleDegraded(SCHEDULES)'],
    }),
    devRoutes: (): PartLines => ({
        imports: [
            "import { devRunSchedule, devSchedules } from '../shared/scheduleDev.ts';",
            "import { SCHEDULES } from '../schedules.ts';",
        ],
        lines: [
            "httpDevRouter.post('/_dev/run-schedule', (c: Context) => devRunSchedule(c, SCHEDULES));",
            "httpDevRouter.get('/_dev/schedules', (c: Context) => devSchedules(c, SCHEDULES));",
        ],
    }),
    catalog: (model) => ({
        schedules: scheduledActors(model).map((entry) => ({
            actor: entry.actor.name,
            schedule: entry.schedule,
            command: entry.command.name,
            query: entry.query?.query.name ?? null,
        })),
    }),
    readme: () => README,
};
