// The model and the helpers of the 0.4 read tests: row rules, personal values, custom fields and select order.

/** A catalog of items: a search index and a plain list over the same events, both with a row rule. */
export const CATALOG = `apiVersion: schema.esdm.io/core/v1
kind: domain
name: shop
metadata:
  annotations:
    esdm-extensions.io/lang: feel
---
apiVersion: schema.esdm.io/core/v1
kind: bounded-context
name: catalog
scope: { domain: shop }
---
apiVersion: schema.esdm.io/core/v1
kind: aggregate
name: item
scope: { domain: shop, boundedContext: catalog }
identifiedBy: { source: state, field: id }
state:
  type: object
  properties:
    id: { type: string }
    owner: { type: string }
  required: [id, owner]
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: listed
scope: { domain: shop, boundedContext: catalog, aggregate: item }
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
    owner: { type: string, x-data-class: none }
    name: { type: string, x-data-class: none }
    color: { type: string, x-data-class: none }
    tier: { type: string, x-data-class: none, x-field-type: select, enum: [gold, silver, bronze], x-options: [ { value: gold }, { value: silver }, { value: bronze } ] }
    contact: { type: string, x-data-class: personal }
    customFields: { type: object, x-custom-fields: { endEvents: [] } }
  required: [id, owner, name, color, tier]
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: contact-changed
scope: { domain: shop, boundedContext: catalog, aggregate: item }
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
    contact: { type: string, x-data-class: personal }
  required: [id, contact]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: list-item
scope: { domain: shop, boundedContext: catalog, aggregate: item }
metadata:
  annotations:
    esdm-extensions.io/lifecycle: create
data:
  type: object
  properties:
    id: { type: string }
    owner: { type: string }
    name: { type: string }
    color: { type: string }
    tier: { type: string }
    contact: { type: string, x-data-class: personal }
    customFields: { type: object, x-custom-fields: { endEvents: [] } }
  required: [id, owner, name, color, tier]
publishes: [listed]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: change-contact
scope: { domain: shop, boundedContext: catalog, aggregate: item }
metadata:
  annotations:
    esdm-extensions.io/lifecycle: mutate
data:
  type: object
  properties:
    id: { type: string }
    contact: { type: string, x-data-class: personal }
  required: [id, contact]
publishes: [contact-changed]
---
apiVersion: schema.esdm.io/core/v1
kind: read-model
name: items
metadata:
  annotations:
    esdm-extensions.io/search-fields: name
scope: { domain: shop, boundedContext: catalog }
paradigm: search-index
schema:
  type: object
  properties:
    id: { type: string }
    owner: { type: string }
    name: { type: string }
    color: { type: string }
    tier: { type: string }
    contact: { type: string }
    customFields: { type: object, x-custom-fields: { endEvents: [] } }
  required: [id, owner, name, color, tier]
projections:
  - { boundedContext: catalog, aggregate: item, event: listed, rule: Insert a row. }
  - { boundedContext: catalog, aggregate: item, event: contact-changed, rule: The next read joins the contact. }
---
apiVersion: schema.esdm.io/core/v1
kind: query
name: find-items
metadata:
  annotations:
    esdm-extensions.io/facets: color
    esdm-extensions.io/rows: row.owner = caller.tenant
scope: { domain: shop, boundedContext: catalog }
readModel: items
parameters:
  type: object
  properties:
    q: { type: string, maxLength: 100 }
    sort: { type: string, enum: [tier, -tier, name] }
result: { type: array, items: { type: object } }
---
apiVersion: schema.esdm.io/core/v1
kind: read-model
name: rows
scope: { domain: shop, boundedContext: catalog }
paradigm: tabular
schema:
  type: object
  properties:
    id: { type: string }
    owner: { type: string }
    tier: { type: string }
    contact: { type: string }
    customFields: { type: object, x-custom-fields: { endEvents: [] } }
  required: [id, owner, tier]
projections:
  - { boundedContext: catalog, aggregate: item, event: listed, rule: Insert a row. }
---
apiVersion: schema.esdm.io/core/v1
kind: query
name: list-rows
metadata:
  annotations:
    esdm-extensions.io/rows: row.owner = caller.tenant
scope: { domain: shop, boundedContext: catalog }
readModel: rows
parameters:
  type: object
  properties:
    sort: { type: string, enum: [tier, -tier] }
result: { type: array, items: { type: object } }
`;

/**
 * Runs in the generated app (after the kit): the projections, the two query handlers, the chains of
 * `personal_events` written as section D of the draft shapes them, and the custom field definitions.
 */
export const SHOP = `
import { projectItems } from './src/read/catalog/items/projections/items.projection.ts';
import { projectRows } from './src/read/catalog/rows/projections/rows.projection.ts';
import { findItemsQueryHandler } from './src/read/catalog/items/queries/findItems.query.ts';
import { listRowsQueryHandler } from './src/read/catalog/rows/queries/listRows.query.ts';
import { personalSql } from './src/shared/personal.ts';
import { useCustomFieldDefinitions } from './src/shared/customFields.ts';
import { ensureIndexes, initMongoDB, upgradeReadModels } from './src/mongodb.ts';
// The read store only: the projections are called directly, so the event store is not needed.
initMongoDB();
await ensureIndexes();
await upgradeReadModels();
const sql = personalSql();
// The stores lane's boot may make these tables; the test needs them in the shape of section D either way.
await sql\`CREATE TABLE IF NOT EXISTS personal_events (id text PRIMARY KEY, position bigint, subject text NOT NULL,
    source text, type text, time timestamptz, data jsonb, specversion text, datacontenttype text, predecessorhash text, hash text,
    hash_version integer, traceparent text, tracestate text, event_id text)\`;
await sql\`CREATE TABLE IF NOT EXISTS forgotten (subject text PRIMARY KEY, at timestamptz)\`;
await sql\`CREATE TABLE IF NOT EXISTS personal_newest (subject text NOT NULL, field text NOT NULL, record text NOT NULL,
    value jsonb NOT NULL, position bigint NOT NULL, event_id text, previous jsonb, PRIMARY KEY (subject, field, record))\`;
let position = 0;
const item = (id, owner, name, color, tier, more = {}) => ({ id, owner, name, color, tier, contact: id, ...more });
const listed = async (...args) => {
    const data = item(...args);
    position++;
    await projectItems(storeEvent('shop.item.listed', '/item/' + data.id, data, position));
    await projectRows(storeEvent('shop.item.listed', '/item/' + data.id, data, position));
};
// A chain written newest first, its hashes opaque, so only the position gives the order (R15-32).
let chained = 0;
const chain = async (subject, ...datas) => {
    const rows = datas.map((data) => [data, {
        id: crypto.randomUUID(), position: ++chained, subject, source: 'https://it', type: 'shop.item.listed',
        time: new Date(), data: sql.json(data), specversion: '1.0', datacontenttype: 'application/json',
        hash_version: 2, predecessorhash: crypto.randomUUID(), hash: crypto.randomUUID(),
    }]);
    for (const [data, row] of rows.reverse()) {
        await sql\`INSERT INTO personal_events \${sql(row)}\`;
        // The store writes the newest row with each chain row (R15-74); a read joins only that.
        for (const [field, value] of Object.entries(data)) {
            await sql\`INSERT INTO personal_newest VALUES (\${subject}, \${field}, '', \${sql.json(value)}, \${row.position})
                ON CONFLICT (subject, field, record) DO UPDATE SET value = EXCLUDED.value, position = EXCLUDED.position
                WHERE personal_newest.position < EXCLUDED.position\`;
        }
    }
};
const erase = async (subject) => {
    await sql\`DELETE FROM personal_events WHERE subject = \${subject}\`;
    await sql\`DELETE FROM personal_newest WHERE subject = \${subject}\`;
};
const forget = (subject) => sql\`INSERT INTO forgotten VALUES (\${subject}, now())\`;
const caller = (tenant) => ({ subject: 'u-' + tenant, tenant, actors: [], roles: [] });
const ask = (handler) => (tenant, params = []) => handler({ data: { params } }, tenant === null ? null : caller(tenant));
const findItems = ask(findItemsQueryHandler);
const listRows = ask(listRowsQueryHandler);
const refusal = async (run) => {
    try {
        await run();
        return 'answered';
    } catch (error) {
        return error.details?.errorCode ?? String(error);
    }
};
const ids = (answer) => answer.items.map((row) => row.id);
const define = (definitions) => useCustomFieldDefinitions(async (tenant) => tenant === 'a' ? definitions : []);
`;
