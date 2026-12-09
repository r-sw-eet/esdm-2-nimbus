import { aggregateInvariants } from './aggregateRules.ts';
import { type BoundaryPlan, planBoundary } from './boundaryPlan.ts';
import type { Aggregate, Command, Findings, Model } from './types.ts';

/** The rules that do not stop a command while they are broken already (0002): per aggregate and per boundary. */
export interface Allowances {
    invariants: string[];
    boundaries: Map<string, string[]>;
}

/** A command whose events delete the aggregate ends its rules with it. */
export const deletes = (aggregate: Aggregate, command: Command): boolean =>
    command.publishes.some((name) => aggregate.event(name)?.lifecycle === 'delete');

/** Whether every write of the command is checked against the boundary: it is bound to it or publishes what it consults. */
export const isJudgedBy = (plan: BoundaryPlan, aggregate: Aggregate, command: Command): boolean =>
    command.boundary === plan.name && command.boundedContext === plan.context ||
    plan.consults.some((c) =>
        c.event.boundedContext === aggregate.boundedContext && c.event.aggregate === aggregate.name &&
        command.publishes.includes(c.event.name)
    );

export const allowances = (aggregate: Aggregate, command: Command, plans: BoundaryPlan[]): Allowances => {
    const named = (rules: { name: string }[]) =>
        rules.map((rule) => rule.name).filter((name) => command.allowedWhileBroken.includes(name));

    return {
        // A create has no state before it that could be broken.
        invariants: command.lifecycle === 'create' || deletes(aggregate, command)
            ? []
            : named(aggregateInvariants(aggregate).rules),
        boundaries: new Map(
            plans.filter((plan) => isJudgedBy(plan, aggregate, command)).map((plan) =>
                [plan.name, named(plan.invariants)] as const
            ).filter(([, names]) => names.length > 0),
        ),
    };
};

export const allowanceFindings = (model: Model): Findings => {
    const commands = model.aggregates().flatMap((aggregate) =>
        aggregate.commands.filter((c) => c.allowedWhileBroken.length > 0).map((command) => ({ aggregate, command }))
    );
    const plans = commands.length === 0 ? [] : model.boundaries.flatMap((b) => planBoundary(b, model).plan ?? []);

    return {
        errors: commands.flatMap(({ aggregate, command }) => {
            const { invariants, boundaries } = allowances(aggregate, command, plans);
            const known = [...invariants, ...[...boundaries.values()].flat()];
            return command.allowedWhileBroken.filter((name) => !known.includes(name)).map((name) =>
                `0002 E8: command "${command.name}": allowed-while-broken names "${name}", which is no invariant that judges it`
            );
        }),
        warnings: [],
    };
};
