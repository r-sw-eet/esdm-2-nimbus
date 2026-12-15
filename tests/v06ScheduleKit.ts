// The app of the recurring jobs tests (0013, R17-4 to R17-15): a help desk whose open tickets a system actor closes
// once a night, one `close-ticket` per row of `open-tickets`, with the day of the due time from its mapping.

import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import { loadAuth } from '../src/model/auth.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import type { Model } from '../src/model/types.ts';
import { loadWiring } from '../src/model/wiring.ts';
import type { TargetName } from './family.ts';

export const MODEL = `apiVersion: schema.esdm.io/core/v1
kind: domain
name: jobs
description: A help desk whose open tickets a system actor closes on a schedule.
metadata:
  annotations:
    esdm-extensions.io/lang: feel
---
apiVersion: schema.esdm.io/core/v1
kind: bounded-context
name: desk
scope:
  domain: jobs
---
apiVersion: schema.esdm.io/core/v1
kind: actor
name: clerk
description: Opens tickets and reads them.
scope:
  domain: jobs
  boundedContext: desk
type: human
responsibilities:
  - open tickets
---
apiVersion: schema.esdm.io/core/v1
kind: actor
name: closer
description: Closes the open tickets every night.
scope:
  domain: jobs
  boundedContext: desk
type: system
responsibilities:
  - close open tickets
metadata:
  annotations:
    esdm-extensions.io/schedule: "0 3 * * * UTC"
    esdm-extensions.io/runs: close-ticket
    esdm-extensions.io/runs-over: open-tickets
    esdm-extensions.io/mapping: "{ id: id, closedOn: today() }"
---
apiVersion: schema.esdm.io/core/v1
kind: aggregate
name: ticket
scope:
  domain: jobs
  boundedContext: desk
identifiedBy:
  source: state
  field: id
state:
  type: object
  properties:
    id: { type: string }
  required: [id]
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: opened
scope:
  domain: jobs
  boundedContext: desk
  aggregate: ticket
data:
  type: object
  properties:
    id: { type: string }
    status: { type: string, default: open }
  required: [id, status]
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: closed
scope:
  domain: jobs
  boundedContext: desk
  aggregate: ticket
data:
  type: object
  properties:
    id: { type: string }
    closedOn: { type: string, format: date }
    status: { type: string, default: closed }
  required: [id, closedOn, status]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: open-ticket
scope:
  domain: jobs
  boundedContext: desk
  aggregate: ticket
metadata:
  annotations:
    esdm-extensions.io/lifecycle: create
    esdm-extensions.io/actors: clerk
data:
  type: object
  properties:
    id: { type: string }
  required: [id]
actors: [clerk]
publishes: [opened]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: close-ticket
scope:
  domain: jobs
  boundedContext: desk
  aggregate: ticket
metadata:
  annotations:
    esdm-extensions.io/lifecycle: mutate
    esdm-extensions.io/actors: closer
data:
  type: object
  properties:
    id: { type: string }
    closedOn: { type: string, format: date }
  required: [id, closedOn]
actors: [closer]
publishes: [closed]
---
apiVersion: schema.esdm.io/core/v1
kind: read-model
name: tickets
scope:
  domain: jobs
  boundedContext: desk
paradigm: tabular
schema:
  type: object
  properties:
    id: { type: string }
    status: { type: string }
  required: [id, status]
projections:
  - boundedContext: desk
    aggregate: ticket
    event: opened
    rule: Insert a row with the id and the status open.
  - boundedContext: desk
    aggregate: ticket
    event: closed
    rule: Set status to closed.
---
apiVersion: schema.esdm.io/core/v1
kind: query
name: list-tickets
scope:
  domain: jobs
  boundedContext: desk
readModel: tickets
metadata:
  annotations:
    esdm-extensions.io/actors: clerk
actors: [clerk]
result:
  type: array
  items:
    type: object
---
apiVersion: schema.esdm.io/core/v1
kind: query
name: open-tickets
scope:
  domain: jobs
  boundedContext: desk
readModel: tickets
metadata:
  annotations:
    esdm-extensions.io/actors: closer
    esdm-extensions.io/rows: row.status = "open"
actors: [closer]
result:
  type: array
  items:
    type: object
`;

export const AUTH = `auth:
  key: \${AUTH_PUBLIC_KEY}
  audience: jobs-test
  claims:
    subject: sub
    tenant: tenant
    actors: roles
`;

/** The model of a YAML text and the auth file, as the CLI reads an app folder. */
export const jobsModel = async (model = MODEL): Promise<{ model: Model; dir: string }> => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-jobs-' });
    await Deno.mkdir(`${dir}/model`);
    await Deno.mkdir(`${dir}/wiring`);
    await Deno.writeTextFile(`${dir}/model/jobs.esdm.yaml`, model);
    await Deno.writeTextFile(`${dir}/wiring/auth.yaml`, AUTH);
    const loaded = createModel(await loadDirectory(`${dir}/model`));
    loaded.wiring = await loadWiring(`${dir}/model`, null);
    loaded.auth = await loadAuth(`${dir}/model`, null);
    return { model: loaded, dir };
};

/** The files of the app of a model. */
export const jobsApp = async (target: TargetName, model = MODEL): Promise<Map<string, string>> => {
    const { model: loaded, dir } = await jobsModel(model);
    try {
        const adapter = target === 'nimbus-esdb' ? new NimbusEventSourcingDbAdapter() : new NimbusPostgresAdapter();
        return adapter.generate(loaded, { appName: 'jobs' }).files();
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};
