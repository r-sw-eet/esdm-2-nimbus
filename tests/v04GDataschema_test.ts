import { assertEquals } from '@std/assert';
import { live } from './live.ts';

// R15-64: both targets store the same envelope (0003 section 4): an event's `dataschema` is kept by neither, so a
// stored event and its read back agree between EventSourcingDB and PostgreSQL.

const SCHEMA = 'https://schemas.example.test/title-cataloged.json';

// blueprint-test: R15-64.dataschema-parity
live('neither target keeps the dataschema of an event', {}, async (app) => {
    const got = await app.ask(`await boot();
await append('library.title.title-cataloged', '/title/t1', { id: 't1', title: 'T', authors: 'A', isbn: 'i',
    year: 2020, subjects: ['S'], genre: 'g', branch: 'b', lat: 1, lng: 2, inventoryNumber: 'n-t1', shelfMark: 's' },
    { dataschema: '${SCHEMA}' });
const store = await import('./src/eventstore/store.ts');
const loaded = [];
for await (const e of store.load('/title/t1')) loaded.push(store.storeEventToNimbusEvent(e));
return {
    stored: JSON.stringify(await store.recent(10)).includes('${SCHEMA}'),
    loaded: loaded.map((e) => e.dataschema ?? null),
};`);
    assertEquals(got, { stored: false, loaded: [null] });
});
