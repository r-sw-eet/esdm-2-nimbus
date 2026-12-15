// The app of the rate limit, framing and challenge tests (R16-5 to R16-19): a company directory with a domain limit,
// doors with their own limits and keys, a policy, two challenge doors and a settings file, as the 1002 example has.

import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import { loadAuth, loadRateLimits } from '../src/model/auth.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { loadWiring } from '../src/model/wiring.ts';
import type { TargetName } from './family.ts';

export const MODEL = `
apiVersion: schema.esdm.io/core/v1
kind: domain
name: directory
description: >-
  A company directory. Each company is a tenant: its admins change only their own company and see
  only their own inquiries. Company admins define roles of their own; support agents may act for a
  company admin. Anyone may read the public list, send an inquiry and sign up for the newsletter.
  Every door is rate limited: 120 requests a minute per caller unless the door says otherwise, and
  the newsletter doors take a proof of work instead of a token.
metadata:
  annotations:
    esdm-extensions.io/lang: feel
    esdm-extensions.io/rate-limit: 120/1m
    esdm-extensions.io/role-admins: company-admin
    esdm-extensions.io/acting-as: support-agent
---
apiVersion: schema.esdm.io/core/v1
kind: bounded-context
name: companies
scope:
  domain: directory
---
apiVersion: schema.esdm.io/core/v1
kind: actor
name: company-admin
description: A person who runs one company's entry.
scope:
  domain: directory
  boundedContext: companies
type: human
responsibilities:
  - change the own company
  - read the own inquiries
  - define roles for colleagues
---
apiVersion: schema.esdm.io/core/v1
kind: actor
name: support-agent
description: Staff who help company admins, also by acting for them.
scope:
  domain: directory
  boundedContext: companies
type: human
responsibilities:
  - change any company
  - act for a company admin
---
apiVersion: schema.esdm.io/core/v1
kind: aggregate
name: company
scope:
  domain: directory
  boundedContext: companies
identifiedBy:
  source: state
  field: id
state:
  type: object
  properties:
    id: { type: string }
    name: { type: string }
    status: { type: string, default: listed }
  required: [id, name, status]
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: listed
scope:
  domain: directory
  boundedContext: companies
  aggregate: company
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
    name: { type: string, x-data-class: none }
  required: [id, name]
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: profile-changed
scope:
  domain: directory
  boundedContext: companies
  aggregate: company
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
    name: { type: string, x-data-class: none }
  required: [id, name]
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: delisted
scope:
  domain: directory
  boundedContext: companies
  aggregate: company
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
  required: [id]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: list-company
description: Support lists a new company; its id is the tenant id of its admins.
scope:
  domain: directory
  boundedContext: companies
  aggregate: company
metadata:
  annotations:
    esdm-extensions.io/lifecycle: create
    esdm-extensions.io/actors: support-agent
    esdm-extensions.io/grantable: "false"
    esdm-extensions.io/rate-limit: 1/1m
data:
  type: object
  properties:
    id: { type: string }
    name: { type: string }
  required: [id, name]
publishes: [listed]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: change-company-profile
scope:
  domain: directory
  boundedContext: companies
  aggregate: company
metadata:
  annotations:
    esdm-extensions.io/lifecycle: mutate
    esdm-extensions.io/actors: company-admin, support-agent
    esdm-extensions.io/access: state.id = caller.tenant or "support-agent" in caller.actors
    esdm-extensions.io/rate-limit: 2/1m
    esdm-extensions.io/rate-key: caller, tenant
data:
  type: object
  properties:
    id: { type: string }
    name: { type: string }
  required: [id, name]
publishes: [profile-changed]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: delist-company
scope:
  domain: directory
  boundedContext: companies
  aggregate: company
metadata:
  annotations:
    esdm-extensions.io/lifecycle: mutate
    esdm-extensions.io/actors: company-admin
    esdm-extensions.io/access: state.id = caller.tenant
    esdm-extensions.io/acting-as: refuse
data:
  type: object
  properties:
    id: { type: string }
  required: [id]
publishes: [delisted]
---
apiVersion: schema.esdm.io/core/v1
kind: read-model
name: companies
scope:
  domain: directory
  boundedContext: companies
paradigm: tabular
schema:
  type: object
  properties:
    id: { type: string }
    name: { type: string }
    status: { type: string }
  required: [id, name, status]
projections:
  - boundedContext: companies
    aggregate: company
    event: listed
    rule: Insert a row with every field of the event.
  - boundedContext: companies
    aggregate: company
    event: profile-changed
    rule: Set name.
  - boundedContext: companies
    aggregate: company
    event: delisted
    rule: Set status to delisted.
---
apiVersion: schema.esdm.io/core/v1
kind: query
name: list-companies
description: The public directory; no actors, so anyone may read it. The settings file raises its limit.
scope:
  domain: directory
  boundedContext: companies
readModel: companies
metadata:
  annotations:
    esdm-extensions.io/rate-limit: 1/1m
    esdm-extensions.io/rate-key: address
result:
  type: array
  items:
    type: object
---
apiVersion: schema.esdm.io/core/v1
kind: bounded-context
name: inquiries
scope:
  domain: directory
---
apiVersion: schema.esdm.io/core/v1
kind: aggregate
name: inquiry
scope:
  domain: directory
  boundedContext: inquiries
identifiedBy:
  source: state
  field: id
state:
  type: object
  properties:
    id: { type: string }
    companyId: { type: string }
    message: { type: string }
    status: { type: string, default: open }
  required: [id, companyId, message, status]
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: sent
scope:
  domain: directory
  boundedContext: inquiries
  aggregate: inquiry
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
    companyId: { type: string, x-data-class: none }
    message: { type: string, x-data-class: none }
  required: [id, companyId, message]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: send-inquiry
description: Public; anyone may ask a company something.
scope:
  domain: directory
  boundedContext: inquiries
  aggregate: inquiry
metadata:
  annotations:
    esdm-extensions.io/lifecycle: create
    esdm-extensions.io/rate-limit: 2/1m
    esdm-extensions.io/rate-key: address
data:
  type: object
  properties:
    id: { type: string }
    companyId: { type: string }
    message: { type: string }
  required: [id, companyId, message]
publishes: [sent]
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: acknowledged
scope:
  domain: directory
  boundedContext: inquiries
  aggregate: inquiry
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
  required: [id]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: acknowledge-inquiry
description: >-
  Sent by the policy below for every inquiry. Its limit of one a minute holds for support agents
  at the door; the policy is never limited.
scope:
  domain: directory
  boundedContext: inquiries
  aggregate: inquiry
metadata:
  annotations:
    esdm-extensions.io/lifecycle: mutate
    esdm-extensions.io/actors: support-agent
    esdm-extensions.io/rate-limit: 1/1m
data:
  type: object
  properties:
    id: { type: string }
  required: [id]
publishes: [acknowledged]
---
apiVersion: schema.esdm.io/core/v1
kind: policy
name: acknowledge
scope: { domain: directory }
deliveryGuarantee: at-most-once
handles:
  - { boundedContext: inquiries, aggregate: inquiry, event: sent }
emits:
  - { boundedContext: inquiries, aggregate: inquiry, command: acknowledge-inquiry }
---
apiVersion: schema.esdm.io/core/v1
kind: read-model
name: inquiries
scope:
  domain: directory
  boundedContext: inquiries
paradigm: tabular
schema:
  type: object
  properties:
    id: { type: string }
    companyId: { type: string }
    message: { type: string }
    status: { type: string }
  required: [id, companyId, message, status]
projections:
  - boundedContext: inquiries
    aggregate: inquiry
    event: sent
    rule: Insert a row with every field of the event and status open.
  - boundedContext: inquiries
    aggregate: inquiry
    event: acknowledged
    rule: Set status to acknowledged.
---
apiVersion: schema.esdm.io/core/v1
kind: query
name: list-my-inquiries
description: A company admin sees the inquiries of the own company only.
scope:
  domain: directory
  boundedContext: inquiries
readModel: inquiries
metadata:
  annotations:
    esdm-extensions.io/actors: company-admin
    esdm-extensions.io/rows: row.companyId = caller.tenant
result:
  type: array
  items:
    type: object
---
apiVersion: schema.esdm.io/core/v1
kind: bounded-context
name: newsletter
scope:
  domain: directory
---
apiVersion: schema.esdm.io/core/v1
kind: aggregate
name: subscriber
scope:
  domain: directory
  boundedContext: newsletter
identifiedBy:
  source: state
  field: id
state:
  type: object
  properties:
    id: { type: string }
    status: { type: string, default: subscribed }
  required: [id, status]
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: subscribed
scope:
  domain: directory
  boundedContext: newsletter
  aggregate: subscriber
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
  required: [id]
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: unsubscribed
scope:
  domain: directory
  boundedContext: newsletter
  aggregate: subscriber
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
  required: [id]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: register
description: Public sign-up; a proof of work keeps scripts out instead of a token.
scope:
  domain: directory
  boundedContext: newsletter
  aggregate: subscriber
metadata:
  annotations:
    esdm-extensions.io/lifecycle: create
    esdm-extensions.io/challenge: "true"
data:
  type: object
  properties:
    id: { type: string }
  required: [id]
publishes: [subscribed]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: unsubscribe
description: Public; its proof of work comes from the settings file (rate-limits.challenge.doors).
scope:
  domain: directory
  boundedContext: newsletter
  aggregate: subscriber
metadata:
  annotations:
    esdm-extensions.io/lifecycle: mutate
data:
  type: object
  properties:
    id: { type: string }
  required: [id]
publishes: [unsubscribed]
`;

export const AUTH = `auth:
  key: \${AUTH_PUBLIC_KEY}
  audience: directory-test
  claims:
    subject: sub
    tenant: tenant
    actors: roles
`;

export const SETTINGS = `rate-limits:
  doors:
    list-companies: { limit: 3/1m }
    list-company: { limit: off }
  tenants:
    c-b: { factor: 2 }
  challenge:
    doors: [unsubscribe]
`;

/** A model edit: one text replaced once. */
export type ModelEdit = [string, string];

/** The app of the model, generated as the CLI does with `wiring/auth.yaml` and `wiring/rate-limits.yaml`. */
export const limitsApp = async (
    target: TargetName,
    options: { edits?: ModelEdit[]; settings?: string | null; auth?: boolean } = {},
): Promise<Map<string, string>> => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-limits-' });
    try {
        let model = MODEL;
        for (const [from, to] of options.edits ?? []) {
            if (model.split(from).length !== 2) throw new Error(`the edit fits not once: ${from}`);
            model = model.replace(from, to);
        }
        await Deno.mkdir(`${dir}/model`);
        await Deno.mkdir(`${dir}/wiring`);
        await Deno.writeTextFile(`${dir}/model/directory.esdm.yaml`, model);
        if (options.auth !== false) await Deno.writeTextFile(`${dir}/wiring/auth.yaml`, AUTH);
        const settings = options.settings === undefined ? SETTINGS : options.settings;
        if (settings !== null) await Deno.writeTextFile(`${dir}/wiring/rate-limits.yaml`, settings);
        const loaded = createModel(await loadDirectory(`${dir}/model`));
        loaded.wiring = await loadWiring(`${dir}/model`, null);
        loaded.auth = await loadAuth(`${dir}/model`, null);
        loaded.rateLimits = await loadRateLimits(`${dir}/model`, null);
        const adapter = target === 'nimbus-esdb' ? new NimbusEventSourcingDbAdapter() : new NimbusPostgresAdapter();
        return adapter.generate(loaded, { appName: 'directory' }).files();
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

const sha256Hex = async (text: string): Promise<string> =>
    Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))))
        .map((b) => b.toString(16).padStart(2, '0')).join('');

/** Solves an ALTCHA challenge as a client does and answers the `X-Challenge` header. */
export const solve = async (challenge: Record<string, unknown>): Promise<string> => {
    const max = Number(challenge.maxnumber);
    for (let number = 0; number <= max; number++) {
        if (await sha256Hex(String(challenge.salt) + number) === challenge.challenge) {
            const solution = {
                algorithm: challenge.algorithm,
                challenge: challenge.challenge,
                number,
                salt: challenge.salt,
                signature: challenge.signature,
            };
            return btoa(JSON.stringify(solution));
        }
    }
    throw new Error('the challenge has no solution');
};
