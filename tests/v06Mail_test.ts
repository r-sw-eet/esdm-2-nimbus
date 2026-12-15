// Mail content (0014): the template files, the holes and their text, the locale pick and the personal join.

import { assert, assertEquals } from '@std/assert';
import { findingsOf, generateApp, privateApp, privateTest } from './v06Kit.ts';
import {
    joinPersonal,
    type MailPiece,
    type MailTemplate,
    pickLocale,
    renderMail,
} from '../src/adapter/nimbus/runtime/mailRender.ts';

type Case = { name: string; event: Record<string, unknown>; subject: string; text: string; html: string };
const VECTOR: { cases: Case[] } = JSON.parse(
    await Deno.readTextFile(new URL('./v06/mail-holes.json', import.meta.url)),
);

/** `[{{ event.v }}]` as the emitter compiles it: a literal, a hole, a literal. */
const around = (open: string, close: string): MailPiece[] => [open, (v) => v.event['v'], close];

const template = (more: Partial<MailTemplate> = {}): MailTemplate => ({
    localeFrom: (v) => v.event['locale'],
    defaultLocale: 'de',
    sender: { name: 'Directory', email: 'noreply@directory.example', env: null },
    locales: {
        de: { subject: around('[', ']'), text: around('[', ']'), html: around('<p>', '</p>') },
        en: { subject: ['Welcome'], text: ['Hello'], html: null },
    },
    ...more,
});

// blueprint-test: R17-19.hole-text
Deno.test('a hole renders null, numbers, dates, lists, a line break in a subject and the html escapes as the vector', () => {
    for (const c of VECTOR.cases) {
        const mail = renderMail(template(), { event: c.event, command: {} });
        assertEquals([mail.subject, mail.text, mail.html], [c.subject, c.text, c.html], c.name);
    }
});

Deno.test('a hole that throws renders empty, rendering never fails', () => {
    const mail = renderMail(
        template({
            locales: { de: { subject: ['a', () => JSON.parse('{'), 'b'], text: ['t'], html: null } },
        }),
        { event: {}, command: {} },
    );
    assertEquals([mail.subject, mail.text, mail.html], ['ab', 't', null]);
});

Deno.test('the locale is the same code without case, else the primary language, else the default', () => {
    const codes = ['de', 'en', 'pt-BR'];
    const picks = ['de', 'EN-gb', 'de-AT', 'fr', null, 42, 'PT-br', 'pt', 'pt-PT', ''].map((value) =>
        pickLocale(value, codes, 'de')
    );
    assertEquals(picks, ['de', 'en', 'de', 'de', 'de', 'de', 'pt-BR', 'pt-BR', 'pt-BR', 'de']);
    const mail = renderMail(template(), { event: { locale: 'en-US' }, command: {} });
    assertEquals([mail.locale, mail.subject, mail.text, mail.html], ['en', 'Welcome', 'Hello', null]);
});

Deno.test('the mail value carries the sender, from the environment for a ${NAME} address', () => {
    Deno.env.set('MAIL_TEST_SENDER', 'team@example.test');
    try {
        const sender = { name: 'Team', email: '', env: 'MAIL_TEST_SENDER' };
        assertEquals(renderMail(template({ sender }), { event: {}, command: {} }).sender, {
            name: 'Team',
            email: 'team@example.test',
        });
        Deno.env.delete('MAIL_TEST_SENDER');
        assertEquals(renderMail(template({ sender }), { event: {}, command: {} }).sender.email, '');
    } finally {
        Deno.env.delete('MAIL_TEST_SENDER');
    }
});

// blueprint-test: R17-22.erased-hole
Deno.test('an erased personal value renders empty in a 0014 mail, a kept one renders its value', async () => {
    const chains: Record<string, { data: unknown }[]> = {
        'kept': [{ data: { v: 'Old Name' } }, { data: JSON.stringify({ v: 'New Name' }) }],
        'erased': [],
    };
    const render = async (subject: string) => {
        const event = await joinPersonal({ v: { $personal: subject }, id: 'c1' }, (s) => Promise.resolve(chains[s]));
        return renderMail(template(), { event, command: {} });
    };
    const kept = await render('kept');
    const erased = await render('erased');
    assertEquals([kept.subject, kept.html], ['[New Name]', '<p>New Name</p>']);
    assertEquals([erased.subject, erased.text, erased.html], ['[]', '[]', '<p></p>']);
});

const PERSONAL_EDIT: [string, string, string] = [
    'model/directory.esdm.yaml',
    `kind: event
name: listed
scope:
  domain: directory
  boundedContext: listing
  aggregate: company
data:
  type: object
  properties:
    id: { type: string }
    name: { type: string }
    email: { type: string }
    locale: { type: string }`,
    `kind: event
name: listed
scope:
  domain: directory
  boundedContext: listing
  aggregate: company
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
    name: { type: string, x-data-class: personal }
    email: { type: string, x-data-class: personal }
    locale: { type: string, x-data-class: none }`,
];

/** A copy of the 0014 example with text edits, `[file, from, to]`; a `to` of null writes `from` as a new file. */
const mailApp = async (edits: [string, string, string | null][] = []): Promise<string> => {
    const dir = await privateApp('0014-mail-content');
    for (const [file, from, to] of edits) {
        const path = `${dir}/${file}`;
        if (to === null) {
            await Deno.writeTextFile(path, from);
            continue;
        }
        const text = await Deno.readTextFile(path);
        assertEquals(text.split(from).length, 2, `${file}: the edit fits not once`);
        await Deno.writeTextFile(path, text.replace(from, to));
    }
    return dir;
};

const generated = async (edits: [string, string, string | null][] = [], target = 'nimbus-eventsourcingdb') => {
    const dir = await mailApp(edits);
    try {
        return await generateApp(dir, target);
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

privateTest('R17-22: a templated call of an app with personal data joins the values before it renders', async () => {
    for (const target of ['nimbus-eventsourcingdb', 'nimbus-postgres']) {
        const out = await generated([PERSONAL_EDIT], target);
        assertEquals(out.code, 0, out.log.join('\n'));
        const calls = out.files.get('src/external/calls.ts') ?? '';
        assert(calls.includes('const event = await joinPersonal(input.event ?? {}, chainOf);'), calls);
        assert(calls.includes("import { chainOf } from '../eventstore/personalStore.ts';"), calls);
        assert(out.files.has('src/eventstore/personalStore.ts'));
    }
});

// blueprint-test: R17-16.template-file
privateTest('a *.mail.yaml file no call names is 0014-E1; a named one is not read as wiring', async () => {
    const named = await generated();
    assertEquals(named.code, 0, named.log.join('\n'));
    assertEquals(findingsOf(named.log).filter((f) => /0014-|0010 W6/.test(f)), []);
    assert(named.files.has('src/shared/mailRender.ts'));
    const calls = named.files.get('src/external/calls.ts') ?? '';
    assert(calls.includes('renderMail(SEND_WELCOME_MAIL_MAIL, { event, command })'), calls);
    const orphan = await generated([['external-systems/outbound/goodbye.mail.yaml', 'default-locale: de\n', null]]);
    assertEquals(orphan.code, 1);
    assertEquals(findingsOf(orphan.log).filter((f) => f.includes('0014-')), [
        'error 0014-E1: outbound/goodbye.mail.yaml: no call names this template',
    ]);
    const missing = await generated([[
        'external-systems/outbound/postbox.yaml',
        'template: welcome.mail.yaml',
        'template: hello.mail.yaml',
    ]]);
    assertEquals(missing.code, 1);
    assertEquals(findingsOf(missing.log).filter((f) => f.includes('0014-')), [
        'error 0014-E1: outbound/postbox.yaml send-welcome-mail: template "hello.mail.yaml" names no *.mail.yaml file next to it',
        'error 0014-E1: outbound/welcome.mail.yaml: no call names this template',
    ]);
});

privateTest(
    'the lints of 0014 refuse a provider id, a bad hole, a bad default, a missing text and an unread mail',
    async () => {
        const outbound = 'external-systems/outbound/';
        const cases: [string, [string, string, string | null], string][] = [
            [
                'E2',
                [
                    `${outbound}postbox.yaml`,
                    '      to:\n',
                    '      templateId:\n        type: integer\n        value: 12\n      to:\n',
                ],
                'error 0014-E2: outbound/postbox.yaml send-welcome-mail: the body carries the provider template id "templateId" beside template',
            ],
            [
                'E3',
                [`${outbound}welcome.mail.yaml`, 'Willkommen, {{ event.name }}', 'Willkommen, {{ event.nickname }}'],
                'error 0014-E3: welcome.mail.yaml: locale de subject: {{ event.nickname }}: ',
            ],
            [
                'E3 conditional',
                [
                    `${outbound}welcome.mail.yaml`,
                    'Welcome, {{ event.name }}',
                    'Welcome, {{ if event.name = null then event.id else event.name }}',
                ],
                'error 0014-E3: welcome.mail.yaml: locale en subject: {{ if event.name = null then event.id else event.name }}: a conditional is outside the subset of a hole',
            ],
            [
                'E3 unclosed',
                [`${outbound}welcome.mail.yaml`, 'Welcome, {{ event.name }}', 'Welcome, {{ event.name'],
                'error 0014-E3: welcome.mail.yaml: locale en subject: a hole opens at "{{ event.name" and never closes',
            ],
            [
                'E4',
                [`${outbound}welcome.mail.yaml`, 'default-locale: de', 'default-locale: fr'],
                'error 0014-E4: welcome.mail.yaml: default-locale "fr" names no locale of the file',
            ],
            [
                'E5',
                [`${outbound}welcome.mail.yaml`, '    subject: "Welcome, {{ event.name }}"\n', ''],
                'error 0014-E5: welcome.mail.yaml: locale en has no subject text',
            ],
            [
                'E5 sender',
                [`${outbound}welcome.mail.yaml`, 'email: noreply@directory.example', 'email: ${lower}'],
                'error 0014-E5: welcome.mail.yaml: sender.email "${lower}" is neither a literal nor ${ENV}',
            ],
            [
                'E6',
                [`${outbound}postbox.yaml`, '      text:\n        type: string\n        from: mail.text\n', ''],
                'error 0014-E6: outbound/postbox.yaml send-welcome-mail: the body does not use mail.text',
            ],
        ];
        for (const [name, edit, finding] of cases) {
            const out = await generated([edit]);
            assertEquals(out.code, 1, name);
            const found = findingsOf(out.log).filter((f) => f.includes('0014-'));
            assert(found.some((f) => f.startsWith(finding)), `${name}: ${found.join('\n')}\n${out.log.join('\n')}`);
        }
    },
);

privateTest('a call without a template that reads mail is 0014-E6', async () => {
    const out = await generated([
        ['external-systems/outbound/postbox.yaml', '    template: welcome.mail.yaml\n', ''],
    ]);
    assertEquals(out.code, 1);
    const found = findingsOf(out.log).filter((f) => f.includes('0014-'));
    assert(
        found.includes(
            'error 0014-E6: outbound/postbox.yaml send-welcome-mail: the body reads mail, but the call has no template',
        ),
        found.join('\n'),
    );
});
