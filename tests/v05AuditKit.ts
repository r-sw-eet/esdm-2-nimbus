// The app of the audit log tests (R16-3, R16-28 to R16-34): a company directory where each company is a tenant, with
// a personal phone, a secret bank account, acting-as for support and an office aggregate without `audit`.

import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import { loadAuth } from '../src/model/auth.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import { loadWiring } from '../src/model/wiring.ts';
import type { TargetName } from './family.ts';

export const MODEL = `apiVersion: schema.esdm.io/core/v1
kind: domain
name: directory
description: >-
  A company directory with an audit log. Each company is a tenant. Company admins and auditors read
  the history of a company: who changed what and when. Admins see the plain fields; auditors also
  see the phone number each change wrote. The bank account never shows. Support agents may act
  for a company admin, and the log names both. Auditors also read what one person did across
  records, within their own company.
metadata:
  annotations:
    esdm-extensions.io/lang: feel
    esdm-extensions.io/role-admins: company-admin
    esdm-extensions.io/acting-as: support-agent
    esdm-extensions.io/audit-callers: company-admin, auditor
    esdm-extensions.io/audit-callers-access: subject = caller.subject or "auditor" in caller.actors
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
  - read the history of the own company
---
apiVersion: schema.esdm.io/core/v1
kind: actor
name: auditor
description: A person who checks the history of the own company, personal values included.
scope:
  domain: directory
  boundedContext: companies
type: human
responsibilities:
  - read the history of the own company
  - read what a colleague did
---
apiVersion: schema.esdm.io/core/v1
kind: actor
name: support-agent
description: Staff who list companies and help company admins, also by acting for them.
scope:
  domain: directory
  boundedContext: companies
type: human
responsibilities:
  - list and forget companies
  - act for a company admin
---
apiVersion: schema.esdm.io/core/v1
kind: aggregate
name: company
scope:
  domain: directory
  boundedContext: companies
metadata:
  annotations:
    esdm-extensions.io/audit: company-admin, auditor
    esdm-extensions.io/audit-access: record.id = caller.tenant
    esdm-extensions.io/audit-personal: '"auditor" in caller.actors'
identifiedBy:
  source: state
  field: id
state:
  type: object
  properties:
    id: { type: string }
    name: { type: string }
    phone: { type: string }
    iban: { type: string }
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
    phone: { type: string, x-data-class: personal }
  required: [id, name, phone]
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
    phone: { type: string, x-data-class: personal }
    iban: { type: string, x-data-class: secret, x-secret: encrypt }
  required: [id, name, phone, iban]
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: forgotten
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
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
    name: { type: string, x-data-class: none }
    phone: { type: string, x-data-class: personal }
  required: [id, name, phone]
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
    esdm-extensions.io/actors: company-admin
    esdm-extensions.io/access: state.id = caller.tenant
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
    name: { type: string, x-data-class: none }
    phone: { type: string, x-data-class: personal }
    iban: { type: string, x-data-class: secret, x-secret: encrypt }
  required: [id, name, phone, iban]
publishes: [profile-changed]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: forget-company
scope:
  domain: directory
  boundedContext: companies
  aggregate: company
metadata:
  annotations:
    esdm-extensions.io/lifecycle: mutate
    esdm-extensions.io/actors: support-agent
    esdm-extensions.io/forget: "true"
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
  required: [id]
publishes: [forgotten]
---
apiVersion: schema.esdm.io/core/v1
kind: aggregate
name: office
description: An office of a company. It has no audit annotation, so it has no audit door.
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
    companyId: { type: string }
    city: { type: string }
    phone: { type: string }
  required: [id, companyId, city, phone]
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: office-opened
scope:
  domain: directory
  boundedContext: companies
  aggregate: office
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
    companyId: { type: string, x-data-class: none }
    city: { type: string, x-data-class: none }
    phone: { type: string, x-data-class: personal }
  required: [id, companyId, city, phone]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: open-office
scope:
  domain: directory
  boundedContext: companies
  aggregate: office
metadata:
  annotations:
    esdm-extensions.io/lifecycle: create
    esdm-extensions.io/actors: company-admin
    esdm-extensions.io/access: data.companyId = caller.tenant
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
    companyId: { type: string, x-data-class: none }
    city: { type: string, x-data-class: none }
    phone: { type: string, x-data-class: personal }
  required: [id, companyId, city, phone]
publishes: [office-opened]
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
    rule: Insert a row with id and name and status listed.
  - boundedContext: companies
    aggregate: company
    event: profile-changed
    rule: Set name.
  - boundedContext: companies
    aggregate: company
    event: forgotten
    rule: Set status to erased.
---
apiVersion: schema.esdm.io/core/v1
kind: query
name: list-companies
description: The public directory; no actors, so anyone may read it.
scope:
  domain: directory
  boundedContext: companies
readModel: companies
result:
  type: array
  items:
    type: object
`;

export const AUTH = `auth:
  key: \${AUTH_PUBLIC_KEY}
  audience: directory-test
  claims:
    subject: sub
    tenant: tenant
    actors: roles
`;

/** The model with every 0003 mark and the forget command taken out: an app that keeps no personal data. */
export const WITHOUT_CLASSES = MODEL.replace(/, x-data-class: \w+(, x-secret: \w+)?/g, '')
    .replace('    esdm-extensions.io/forget: "true"\n', '');

/** The app of a model, generated as the CLI does with `wiring/auth.yaml`. */
export const auditApp = async (target: TargetName, model = MODEL): Promise<Map<string, string>> => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-audit-' });
    try {
        await Deno.mkdir(`${dir}/model`);
        await Deno.mkdir(`${dir}/wiring`);
        await Deno.writeTextFile(`${dir}/model/directory.esdm.yaml`, model);
        await Deno.writeTextFile(`${dir}/wiring/auth.yaml`, AUTH);
        const loaded = createModel(await loadDirectory(`${dir}/model`));
        loaded.wiring = await loadWiring(`${dir}/model`, null);
        loaded.auth = await loadAuth(`${dir}/model`, null);
        const adapter = target === 'nimbus-esdb' ? new NimbusEventSourcingDbAdapter() : new NimbusPostgresAdapter();
        return adapter.generate(loaded, { appName: 'directory' }).files();
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};
