// The issue rule of a type's own check and the stored form of a datetime (0017 sections 1 and 2).

import { assertEquals } from '@std/assert';
import { createModel } from '../src/model/modelFactory.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { valueRules } from '../src/model/valueRules.ts';
import { askApp } from './family.ts';
import { v04App } from './v04DoorsKit.ts';

const sites = await v04App('v04-field-types', 'nimbus-esdb');

const checked = (cases: [string, Record<string, unknown>, unknown][]) =>
    askApp(
        sites,
        `
import { checkTyped } from './src/shared/fields.ts';
const t = (base, options) => ({ base, named: null, message: null, options, checks: [] });
return input.map(([base, options, value]) => checkTyped(t(base, options), value));`,
        cases,
    );

// blueprint-test: R15-85.type-rule
Deno.test("a value the type's own check refuses is rule type, as a wrong JSON type is", async () => {
    const answer = await checked([
        ['text', {}, 'a\u0007b'],
        ['long-text', {}, 'a\u0000b'],
        ['email', {}, 'ann.example.test'],
        ['url', {}, 'ftp://example.test'],
        ['phone', { region: 'DE' }, 'call me'],
        ['date', {}, '2001-02-30'],
        ['datetime', {}, '2026-12-13 14:00'],
        ['link', { to: 'site' }, ''],
        ['link', { to: 'site', many: true }, ['s-1', '']],
        ['user', {}, ''],
        ['location', {}, { lat: 91, lng: 7.6 }],
        ['boolean', {}, 'yes'],
    ]);
    assertEquals(answer.map((outcome: { failure: { rule: string } }) => outcome.failure.rule), [
        'type',
        'type',
        'type',
        'type',
        'type',
        'type',
        'type',
        'type',
        'type',
        'type',
        'type',
        'type',
    ]);
});

// blueprint-test: R15-86.datetime-form
Deno.test('a datetime is stored in UTC as YYYY-MM-DDTHH:MM:SSZ, without a fraction', async () => {
    const answer = await checked([
        ['datetime', {}, '2026-12-13T14:00:00+01:00'],
        ['datetime', {}, '2026-12-13T14:00:00.750+01:00'],
        ['datetime', { precision: 'minute' }, '2026-12-13T14:05:59Z'],
    ]);
    assertEquals(answer.map((outcome: { value: unknown }) => outcome.value), [
        '2026-12-13T13:00:00Z',
        '2026-12-13T13:00:00Z',
        '2026-12-13T14:05:00Z',
    ]);
});

// blueprint-test: R15-89.custom-check
Deno.test('a custom field or tenant type takes a check over value; one that reads another name is refused', async () => {
    const answer = await askApp(
        sites,
        `
import { optionProblems, typedSpec } from './src/system/typeRules.ts';
import { checkTyped } from './src/shared/fields.ts';
const context = { aggregates: ['site'], actors: [] };
const seats = typedSpec('integer', { minimum: 1, check: 'value <= 500' }, null);
const plz = { name: 'plz', base: 'text', options: { check: 'starts with(value, "1")' }, label: null, message: 'Five digits' };
const zip = typedSpec('plz', { check: 'not(value = "19999")' }, plz);
const day = typedSpec('date', { check: 'value >= date("2000-01-01")' }, null);
return {
    seats: [checkTyped(seats, 12).failure, checkTyped(seats, 501).failure, checkTyped(seats, 0).failure],
    zip: [checkTyped(zip, '12345').failure, checkTyped(zip, '22345').failure, checkTyped(zip, '19999').failure],
    day: [checkTyped(day, '2001-02-28').failure, checkTyped(day, '1999-12-31').failure],
    refused: [
        optionProblems('integer', { check: 'value <= 500' }, context),
        optionProblems('integer', { check: 'seats <= 500' }, context),
        optionProblems('integer', { check: 'value <=' }, context),
        optionProblems('integer', { check: 7 }, context),
    ],
};`,
    );
    assertEquals(answer, {
        seats: [null, { rule: 'check' }, { rule: 'minimum', limit: 1 }],
        zip: [null, { rule: 'check' }, { rule: 'check' }],
        day: [null, { rule: 'check' }],
        refused: [
            [],
            [{ option: 'check', rule: 'check' }],
            [{ option: 'check', rule: 'check' }],
            [{ option: 'check', rule: 'check' }],
        ],
    });
});

// blueprint-test: R15-86.datetime-form
Deno.test('a model datetime field keeps its typed stored form: the command judges no date-time format again', async () => {
    const model = createModel(await loadDirectory('examples/v04-field-types/model'));
    const site = model.aggregates().find((aggregate) => aggregate.name === 'site')!;
    const register = site.commands.find((command) => command.name === 'register-site')!;
    assertEquals(valueRules(site, register).get('audited'), undefined);
});
