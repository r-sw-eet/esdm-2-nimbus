// What a command from outside (HTTP, a webhook) must look like beyond its types. A reaction sends what is already
// stored, so its commands pass here unseen, and stored events are never asked.

import { z } from 'zod';
import { unkept } from './openValue.ts';
import { type Issue, judge, type Rule } from './values.ts';

/** Marks a command that comes from outside. */
export const DOOR = { door: true } as const;

/** The input schema of a command, plus what its data must hold when it comes from outside. */
export const atDoor = <S extends z.ZodType<{ data: Record<string, unknown> }>>(
    schema: S,
    rules: Readonly<Record<string, Rule>>,
    open: readonly string[],
) => schema.transform((command, context): z.infer<S> => {
    if ((command as { door?: unknown }).door !== true) return command;
    const issues: Issue[] = [];
    for (const name of open) {
        const message = unkept(command.data[name]);
        if (message !== null) issues.push({ path: ['data', name], message });
    }
    const data = judge({ properties: rules }, command.data, ['data'], issues);
    for (const { path, message } of issues) context.addIssue({ code: 'custom', path, message });
    return { ...command, data };
});
