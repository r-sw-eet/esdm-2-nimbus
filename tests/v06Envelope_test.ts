// The event envelope of a webhook delivery and of the stream (R17-59) against a vector computed with Python.

import { assertEquals, assertThrows } from '@std/assert';
import { envelope, type EnvelopeEvent } from '../src/adapter/nimbus/runtime/envelope.ts';

interface Case {
    name: string;
    event: EnvelopeEvent;
    version: number;
    hidden: string[];
    envelope: string;
}

const VECTOR = JSON.parse(
    await Deno.readTextFile(new URL('./v06/webhook-envelope.json', import.meta.url)),
) as { cases: Case[] };

// blueprint-test: R17-59.envelope
for (const c of VECTOR.cases) {
    Deno.test(`the envelope is byte equal to the vector: ${c.name}`, () => {
        assertEquals(envelope(c.event, c.version, c.hidden), c.envelope);
    });
}

Deno.test('an envelope of a stored time that is no time is refused', () => {
    const event: EnvelopeEvent = { id: '1', source: 'app', type: 't', subject: '/s', time: 'never', data: {} };
    assertThrows(() => envelope(event, 1, []), Error, 'is no time');
});
