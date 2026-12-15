// The app of the early token end tests (R16-47 to R16-49): members with a personal e-mail address who may be forgotten,
// support agents who act for them, tokens from an OIDC issuer with a back-channel logout door.

import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import { loadAuth } from '../src/model/auth.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import type { Model } from '../src/model/types.ts';
import { loadWiring } from '../src/model/wiring.ts';
import type { TargetName } from './family.ts';

export const PEOPLE = `apiVersion: schema.esdm.io/core/v1
kind: domain
name: people
description: >-
  Members keep a profile with a personal e-mail address and may ask to be forgotten. The identity
  provider issues the tokens. When a member is forgotten, or the provider signs a member out, every
  token of that member issued before stops working at once, not only when it expires. Support
  agents may act for a member.
metadata:
  annotations:
    esdm-extensions.io/lang: feel
    esdm-extensions.io/acting-as: support-agent
---
apiVersion: schema.esdm.io/core/v1
kind: bounded-context
name: profiles
scope:
  domain: people
---
apiVersion: schema.esdm.io/core/v1
kind: actor
name: member
description: A person with a profile; the token's subject is the profile id.
scope:
  domain: people
  boundedContext: profiles
type: human
responsibilities:
  - keep the own profile
  - ask to be forgotten
---
apiVersion: schema.esdm.io/core/v1
kind: actor
name: support-agent
description: Staff who help members, also by acting for them.
scope:
  domain: people
  boundedContext: profiles
type: human
responsibilities:
  - act for a member
---
apiVersion: schema.esdm.io/core/v1
kind: aggregate
name: person
scope:
  domain: people
  boundedContext: profiles
identifiedBy:
  source: state
  field: id
state:
  type: object
  properties:
    id: { type: string }
    email: { type: string }
    status: { type: string, default: active }
  required: [id, email, status]
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: profile-created
scope:
  domain: people
  boundedContext: profiles
  aggregate: person
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
    email: { type: string, x-data-class: personal }
  required: [id, email]
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: email-changed
scope:
  domain: people
  boundedContext: profiles
  aggregate: person
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
    email: { type: string, x-data-class: personal }
  required: [id, email]
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: forgotten
scope:
  domain: people
  boundedContext: profiles
  aggregate: person
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
  required: [id]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: create-profile
scope:
  domain: people
  boundedContext: profiles
  aggregate: person
metadata:
  annotations:
    esdm-extensions.io/lifecycle: create
    esdm-extensions.io/actors: member
    esdm-extensions.io/access: data.id = caller.subject
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
    email: { type: string, x-data-class: personal }
  required: [id, email]
publishes: [profile-created]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: change-email
scope:
  domain: people
  boundedContext: profiles
  aggregate: person
metadata:
  annotations:
    esdm-extensions.io/lifecycle: mutate
    esdm-extensions.io/actors: member
    esdm-extensions.io/access: state.id = caller.subject
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
    email: { type: string, x-data-class: personal }
  required: [id, email]
publishes: [email-changed]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: forget-me
description: A member asks to be forgotten. The forget also ends every token of the member issued before it.
scope:
  domain: people
  boundedContext: profiles
  aggregate: person
metadata:
  annotations:
    esdm-extensions.io/lifecycle: mutate
    esdm-extensions.io/actors: member
    esdm-extensions.io/access: state.id = caller.subject
    esdm-extensions.io/acting-as: refuse
    esdm-extensions.io/forget: "true"
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
  required: [id]
publishes: [forgotten]
---
apiVersion: schema.esdm.io/core/v1
kind: read-model
name: profiles
scope:
  domain: people
  boundedContext: profiles
paradigm: tabular
schema:
  type: object
  properties:
    id: { type: string }
    email: { type: string }
    status: { type: string }
  required: [id, status]
projections:
  - boundedContext: profiles
    aggregate: person
    event: profile-created
    rule: Insert a row with the id and status active; email is joined from the chain at read time.
  - boundedContext: profiles
    aggregate: person
    event: forgotten
    rule: Set status to erased.
---
apiVersion: schema.esdm.io/core/v1
kind: query
name: my-profile
scope:
  domain: people
  boundedContext: profiles
readModel: profiles
metadata:
  annotations:
    esdm-extensions.io/actors: member
    esdm-extensions.io/rows: row.id = caller.subject
result:
  type: array
  items:
    type: object
`;

export const CLIENT_ID = 'people-app';

export const AUTH = `auth:
  issuer: \${AUTH_ISSUER}
  audience: people
  claims:
    subject: sub
    tenant: tenant
    actors: roles
  logout:
    backChannel: true
    clientId: ${CLIENT_ID}
`;

/** Runs `use` on the model with its auth.yaml, as the CLI reads them, while the files exist; `auth` null: none. */
const withModel = async <T>(auth: string | null, model: string, use: (loaded: Model) => T): Promise<T> => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-token-end-' });
    try {
        await Deno.mkdir(`${dir}/model`);
        await Deno.mkdir(`${dir}/wiring`);
        await Deno.writeTextFile(`${dir}/model/people.esdm.yaml`, model);
        if (auth !== null) await Deno.writeTextFile(`${dir}/wiring/auth.yaml`, auth);
        const loaded = createModel(await loadDirectory(`${dir}/model`));
        loaded.wiring = await loadWiring(`${dir}/model`, null);
        loaded.auth = await loadAuth(`${dir}/model`, null);
        return use(loaded);
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

/** The model with its auth.yaml. */
export const peopleModel = (auth: string | null = AUTH, model = PEOPLE): Promise<Model> =>
    withModel(auth, model, (loaded) => loaded);

/** The app of the model on a target. */
export const peopleApp = (target: TargetName, auth: string | null = AUTH): Promise<Map<string, string>> =>
    withModel(auth, PEOPLE, (loaded) => {
        const adapter = target === 'nimbus-esdb' ? new NimbusEventSourcingDbAdapter() : new NimbusPostgresAdapter();
        return adapter.generate(loaded, { appName: 'people' }).files();
    });
