import { accessFindings } from '../lint/accessRules.ts';
import { dataClassFindings } from '../lint/dataClassRules.ts';
import { fieldTypeFindings } from '../lint/fieldTypeRules.ts';
import { flagFindings } from '../lint/flagRules.ts';
import { stateMachineFindings } from '../lint/stateMachineRules.ts';
import { uploadFindings } from '../lint/uploadRules.ts';
import { v05Findings } from '../lint/v05Rules.ts';
import { v06Findings } from '../lint/v06Rules.ts';
import { allowanceFindings } from './allowances.ts';
import { aggregateInvariants, eventFindings, guardFindings } from './aggregateRules.ts';
import { boundCommandErrors, planBoundary } from './boundaryPlan.ts';
import { planProcessManager } from './pmPlan.ts';
import { planPolicy } from './policyPlan.ts';
import { planQuery, readModelFindings } from './queryPlan.ts';
import { mismatch, schemaType } from '../feel/feel.ts';
import type { Aggregate, Findings, Model, ReadModel } from './types.ts';
import { valueFindings } from './valueRules.ts';
import { planWiring } from './wiring.ts';

/** Every gate of the proposals over a resolved model. All run, so the author sees every finding at once. */
export const gateFindings = (model: Model): Findings => {
    const all: Findings[] = [
        model.findings,
        ...model.aggregates().flatMap((aggregate) => [
            ...(aggregate.stateMachine === null ? [] : [stateMachineFindings(aggregate, aggregate.stateMachine)]),
            guardFindings(aggregate),
            eventFindings(aggregate),
            hiddenDefaultFindings(aggregate),
            aggregateInvariants(aggregate),
        ]),
        valueFindings(model),
        allowanceFindings(model),
        scenarioFindings(model),
        ...model.policies.map((policy) => planPolicy(policy, model)),
        ...model.processManagers.map((pm) => planProcessManager(pm, model)),
        ...model.boundaries.map((boundary) => planBoundary(boundary, model)),
        { errors: boundCommandErrors(model), warnings: [] },
        ...model.boundedContexts.flatMap((context) => [
            ...context.readModels.flatMap((readModel) => [
                readModelFindings(readModel),
                projectionFindings(model, readModel),
            ]),
            ...context.queries.map((query): Findings => {
                const readModel = context.readModel(query.readModel);
                return readModel === null
                    ? {
                        errors: [
                            `core: query "${query.name}": the read model "${query.readModel}" does not exist in "${context.name}"`,
                        ],
                        warnings: [],
                    }
                    : planQuery(query, readModel, readModel.key);
            }),
        ]),
        planWiring(model),
        // R15-54: the lints of 0003, 0004 with 0011, 0012, 0017 and the 0002 flags.
        dataClassFindings(model),
        accessFindings(model),
        uploadFindings(model),
        fieldTypeFindings(model),
        flagFindings(model),
        // R16-4: the lints of the 0.5 drafts.
        v05Findings(model),
        // R17-1: the lints of the 0.6 drafts, each in its lane's module under src/lint/v06/.
        v06Findings(model),
    ];

    return {
        errors: [...new Set(all.flatMap((f) => f.errors))],
        warnings: [...new Set(all.flatMap((f) => f.warnings))],
    };
};

/** A projection of an event that does not exist would leave its rows as they are, and nobody would know why. */
const projectionFindings = (model: Model, readModel: ReadModel): Findings => {
    const at = `core: read model "${readModel.name}"`;
    const found = readModel.projections.map((p) => ({ p, event: model.event(p) }));
    const events = found.flatMap(({ event }) => event ?? []);
    const anchor = events.find((e) => e.lifecycle === 'create') ?? events[0];
    // Rows that the anchor keys by a field of its own are out of reach for an event without that field.
    const keyless = events.filter((event) =>
        !event.data.has(readModel.key) &&
        (model.aggregate(event.boundedContext, event.aggregate)?.free === true || anchor.data.has(readModel.key))
    );

    // Two aggregates keyed by a field of one name: the event finds the row whose key equals its own record's id.
    const foreign = events.filter((event) => {
        const own = model.aggregate(event.boundedContext, event.aggregate);
        const first = model.aggregate(anchor.boundedContext, anchor.aggregate);
        return own !== null && first !== null && own !== first && !own.free &&
            own.identityField === readModel.key && first.identityField === readModel.key;
    }).map((event) =>
        `${at}: "${event.name}" writes the row whose "${readModel.key}" is the id of its own "${event.aggregate}", ` +
        `which is a row of "${anchor.aggregate}" only when both share one id`
    );
    // A projection copies fields by name; a rule in prose, such as a count, changes no column.
    const unfed = events.length === 0 ? [] : readModel.columns.fields
        .filter((column) =>
            column.name !== readModel.key && column.customFields === null &&
            !events.some((event) =>
                event.data.has(column.name) ||
                model.aggregate(event.boundedContext, event.aggregate)?.identityField === column.name
            )
        )
        .map((column) =>
            `${at}: no projected event has a field "${column.name}", so the column never changes; a projection copies ` +
            'fields by name and does not follow a rule in prose'
        );

    const others = events.flatMap((event) =>
        event.data.fields.flatMap((field) => {
            const column = readModel.columns.field(field.name);
            const other = column === null ? null : mismatch(schemaType(field.schema), schemaType(column.schema));
            return other === null
                ? []
                : [`${at}: "${field.name}" of "${event.name}" ${other}, as the column of this name is`];
        })
    );

    return {
        errors: [
            ...others,
            ...found.filter(({ event }) => event === null).map(({ p }) =>
                `${at}: the projected event "${p.event}" does not exist in "${p.boundedContext}"`
            ),
            ...keyless.map((event) => `${at}: "${event.name}" has no "${readModel.key}", so it finds no row`),
        ],
        warnings: [...foreign, ...unfed],
    };
};

/**
 * A change takes a field its command lacks from the state before the default of the event (R9-15), so a default under
 * the name of a state field never applies: the command would write the old value again.
 */
const hiddenDefaultFindings = (aggregate: Aggregate): Findings => ({
    errors: aggregate.stateMachine !== null && aggregate.state.has('status')
        ? [
            `core: aggregate "${aggregate.name}": its state has a field "status", the name the state machine keeps the ` +
            'state under; give the field another name',
        ]
        : [],
    warnings: aggregate.free
        ? []
        : aggregate.commands.filter((c) => c.lifecycle !== 'create').flatMap((command) =>
            aggregate.events.filter((event) => command.publishes.includes(event.name)).flatMap((event) =>
                event.data.fields
                    .filter((field) =>
                        field.hasDefault && field.name !== aggregate.identityField && !command.data.has(field.name) &&
                        aggregate.state.has(field.name)
                    )
                    .map((field) =>
                        `core: command "${command.name}": "${event.name}" takes "${field.name}" from the state, so its ` +
                        `default ${JSON.stringify(field.default_)} never applies; give the command a field of this name`
                    )
            )
        ),
});

/**
 * A command emits exactly the events it publishes, so the events a scenario expects are among them. A further event is
 * a cascade, which belongs in a policy.
 */
const scenarioFindings = (model: Model): Findings => {
    const errors: string[] = [];
    for (const feature of model.features) {
        const aggregate = model.aggregate(feature.boundedContext, feature.aggregate);
        for (const scenario of feature.scenarios) {
            const at = `core: feature "${feature.name}": scenario "${scenario.name}"`;
            const command = aggregate?.commands.find((c) => c.name === scenario.commandName);
            if (command === undefined) {
                errors.push(`${at}: the command "${scenario.commandName}" does not exist`);
                continue;
            }
            if (scenario.isRejection()) continue;
            for (const { event } of scenario.thenEvents.filter((e) => !command.publishes.includes(e.event))) {
                errors.push(
                    `${at}: "${command.name}" does not publish "${event}"; a further event belongs in a policy`,
                );
            }
        }
    }

    return { errors, warnings: [] };
};
