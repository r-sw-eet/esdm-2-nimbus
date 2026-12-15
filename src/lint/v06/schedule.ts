// The lints of Recurring jobs (0013, R17-4, R17-5): 0013-E1 to E4, W1 and W2; the codes are in ../v06Codes.ts.

import { checkMapping, parseMapping } from '../../feel/mapping.ts';
import { type FeelNode, scopeOf } from '../../feel/feel.ts';
import { ANNOTATION } from '../../model/marks.ts';
import type { Actor, Field, Findings, Model } from '../../model/types.ts';
import { parseSchedule } from '../../adapter/nimbus/runtime/cron.ts';
import { commandsNamed, queriesNamed } from '../../adapter/nimbus/v06/schedule.ts';
import type { V06Lint } from '../v06Rules.ts';

const MARKS = [ANNOTATION.schedule, ANNOTATION.runs, ANNOTATION.runsOver] as const;

const short = (mark: string): string => mark.slice(mark.indexOf('/') + 1);

/** A field the default or a missing mapping entry leaves out must be optional or have a default. */
const fillable = (field: Field): boolean => !field.required || field.hasDefault;

const actorFindings = (model: Model, actor: Actor, out: Findings): void => {
    const marks = actor.annotations;
    if (!MARKS.some((mark) => marks[mark] !== undefined)) return;
    const at = `actor "${actor.name}"`;
    const error = (code: string, message: string) => out.errors.push(`0013-${code}: ${at}: ${message}`);
    if (actor.type !== 'system') {
        error('E2', `the schedule annotations sit on a ${actor.type} actor; only a system actor runs a schedule`);
        return;
    }
    const schedule = marks[ANNOTATION.schedule];
    if (schedule === undefined) {
        error('E2', 'runs and runs-over need a schedule');
        return;
    }
    try {
        parseSchedule(schedule);
    } catch (e) {
        error('E1', `schedule "${schedule}": ${(e as Error).message}`);
    }
    const runs = (marks[ANNOTATION.runs] ?? '').trim();
    if (runs === '') {
        if (marks[ANNOTATION.runsOver] !== undefined || marks[ANNOTATION.mapping] !== undefined) {
            error('E2', 'runs-over and mapping need runs');
        } else {
            out.warnings.push(`0013-W2: ${at}: a schedule with no runs: the actor wakes and does nothing`);
        }
        return;
    }
    const named = runs.split(/[\s,]+/);
    if (named.length > 1) {
        error('E2', `runs names ${named.length} commands; one actor runs one command, a second job is a second actor`);
        return;
    }
    const commands = commandsNamed(model, runs, actor.boundedContext);
    if (commands.length !== 1) {
        error(
            'E2',
            commands.length === 0
                ? `runs "${runs}" is no command of the domain`
                : `runs "${runs}" names ${commands.length} commands`,
        );
        return;
    }
    const { command } = commands[0];
    if (!(command.door.actors ?? []).includes(actor.name)) {
        error('E3', `the command "${command.name}" does not name the actor in its actor list`);
    }
    const over = (marks[ANNOTATION.runsOver] ?? '').trim();
    let columns: Field[] = [];
    if (over !== '') {
        const queries = queriesNamed(model, over, actor.boundedContext);
        const query = queries.length === 1 ? queries[0] : null;
        if (query === null || !query.isList) {
            error('E3', `runs-over "${over}" is no list query of the domain`);
        } else {
            if (!(query.door.actors ?? []).includes(actor.name)) {
                error('E3', `the query "${query.name}" does not name the actor in its actor list`);
            }
            if (query.door.rows === null) {
                out.warnings.push(
                    `0013-W1: ${at}: the query "${query.name}" has no row rule: every run sends "${command.name}" ` +
                        'for every row',
                );
            }
            columns = model.boundedContexts.find((c) => c.name === query.boundedContext)?.readModel(query.readModel)
                ?.columns.fields ?? [];
        }
    }
    const text = marks[ANNOTATION.mapping];
    let mapping = new Map<string, FeelNode>();
    if (text !== undefined) {
        try {
            mapping = parseMapping(text);
        } catch (e) {
            error('E4', `the mapping is not a 0005 context: ${(e as Error).message}`);
            return;
        }
        for (const key of mapping.keys()) {
            if (!command.data.has(key)) {
                error('E4', `the mapping names "${key}", which "${command.name}" does not declare`);
            }
        }
        for (const message of new Set(checkMapping(mapping, scopeOf(columns), scopeOf(command.data)))) {
            error('E4', `the mapping: ${message}`);
        }
    }
    for (const field of command.data) {
        const filled = mapping.size > 0 ? mapping.has(field.name) : columns.some((c) => c.name === field.name);
        if (!filled && !fillable(field)) error('E4', `nothing fills "${field.name}", which "${command.name}" requires`);
    }
};

export const scheduleLint: V06Lint = {
    findings: (model: Model): Findings => {
        const out: Findings = { errors: [], warnings: [] };
        for (const actor of model.actors) actorFindings(model, actor, out);
        return out;
    },
    placement: (kind, at, annotations) =>
        kind === 'actor'
            ? []
            : MARKS.filter((mark) => annotations[mark] !== undefined).map((mark) =>
                `0013-E2: ${at}: ${short(mark)} sits on a ${kind}; it belongs on a system actor`
            ),
};
