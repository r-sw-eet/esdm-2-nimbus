// The apps of the second factor tests (R16-35 to R16-45): the sign-in example with a second factor, role admins and a
// `needs-factor` door, and the actors example in key mode with `claims.factor`.

import type { Edit, TargetName } from './family.ts';
import { v04App } from './v04DoorsKit.ts';

/** The notes model of 0.5: own sign-in, teams as tenants, writers as role admins, deleting needs a factor. */
export const NOTES_MODEL = `
apiVersion: schema.esdm.io/core/v1
kind: domain
name: notes
description: >-
  People register with an e-mail address and a password and keep private notes. The app signs
  them in itself; no identity provider runs. Writing a note needs a confirmed address, deleting one
  a second factor (TOTP, a recovery code or a passkey). Each writer of a team (the tenant) may
  lock and unlock the accounts of that team.
metadata:
  annotations:
    esdm-extensions.io/lang: feel
    esdm-extensions.io/role-admins: writer
---
apiVersion: schema.esdm.io/core/v1
kind: bounded-context
name: accounts
scope:
  domain: notes
---
apiVersion: schema.esdm.io/core/v1
kind: actor
name: writer
description: A registered person who keeps notes.
scope:
  domain: notes
  boundedContext: accounts
type: human
responsibilities:
  - keep own notes
---
apiVersion: schema.esdm.io/core/v1
kind: aggregate
name: account
scope:
  domain: notes
  boundedContext: accounts
identifiedBy:
  source: state
  field: id
state:
  type: object
  properties:
    id: { type: string }
    email: { type: string }
    team: { type: string }
  required: [id, email, team]
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: registered
scope:
  domain: notes
  boundedContext: accounts
  aggregate: account
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
    email: { type: string, x-data-class: personal, x-sign-in: name }
    password: { type: string, x-data-class: secret, x-secret: hash, x-sign-in: password }
    team: { type: string, x-data-class: none, x-sign-in: tenant }
  required: [id, email, password, team]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: register
scope:
  domain: notes
  boundedContext: accounts
  aggregate: account
metadata:
  annotations:
    esdm-extensions.io/lifecycle: create
    esdm-extensions.io/sign-in: register
    esdm-extensions.io/sign-in-actors: writer
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
    email: { type: string, x-data-class: personal, x-sign-in: name }
    password: { type: string, x-data-class: secret, x-secret: hash, x-sign-in: password }
    team: { type: string, x-data-class: none, x-sign-in: tenant }
  required: [id, email, password, team]
publishes: [registered]
---
apiVersion: schema.esdm.io/core/v1
kind: bounded-context
name: notebook
scope:
  domain: notes
---
apiVersion: schema.esdm.io/core/v1
kind: aggregate
name: note
scope:
  domain: notes
  boundedContext: notebook
identifiedBy:
  source: state
  field: id
state:
  type: object
  properties:
    id: { type: string }
    owner: { type: string }
    text: { type: string }
  required: [id, owner, text]
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: written
scope:
  domain: notes
  boundedContext: notebook
  aggregate: note
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
    owner: { type: string, x-data-class: none }
    text: { type: string, x-data-class: personal, x-data-subject: owner }
  required: [id, owner, text]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: write-note
description: The owner comes from the token, never from the client.
scope:
  domain: notes
  boundedContext: notebook
  aggregate: note
metadata:
  annotations:
    esdm-extensions.io/lifecycle: create
    esdm-extensions.io/actors: writer
    esdm-extensions.io/needs-confirmed: "true"
    esdm-extensions.io/access: data.owner = caller.subject
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
    owner: { type: string, x-data-class: none }
    text: { type: string, x-data-class: personal, x-data-subject: owner }
  required: [id, owner, text]
publishes: [written]
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: deleted
scope:
  domain: notes
  boundedContext: notebook
  aggregate: note
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
  required: [id]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: delete-note
description: Deleting needs a token that shows a second factor.
scope:
  domain: notes
  boundedContext: notebook
  aggregate: note
metadata:
  annotations:
    esdm-extensions.io/lifecycle: mutate
    esdm-extensions.io/actors: writer
    esdm-extensions.io/needs-factor: "true"
    esdm-extensions.io/access: state.owner = caller.subject
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
  required: [id]
publishes: [deleted]
---
apiVersion: schema.esdm.io/core/v1
kind: read-model
name: notes
scope:
  domain: notes
  boundedContext: notebook
paradigm: tabular
schema:
  type: object
  properties:
    id: { type: string }
    owner: { type: string }
    text: { type: string }
  required: [id, owner]
projections:
  - boundedContext: notebook
    aggregate: note
    event: written
    rule: Insert a row with id and owner; text is joined from the owner's chain at read time.
  - boundedContext: notebook
    aggregate: note
    event: deleted
    rule: Delete the row.
---
apiVersion: schema.esdm.io/core/v1
kind: query
name: my-notes
scope:
  domain: notes
  boundedContext: notebook
readModel: notes
metadata:
  annotations:
    esdm-extensions.io/actors: writer
    esdm-extensions.io/rows: row.owner = caller.subject
result:
  type: array
  items:
    type: object
`;

/** The sign-in example with the notes model of 0.5. */
export const notesApp = (target: TargetName, edits: Edit[] = []): Promise<Map<string, string>> =>
    v04App('v04-sign-in', target, [
        { file: 'model/notes.esdm.yaml', drop: true },
        { file: 'model/notes.esdm.yaml', from: null, to: NOTES_MODEL },
        ...edits,
    ]);

/** The actors example in key mode, with `claims.factor` and a `needs-factor` door. */
export const directoryApp = (target: TargetName, factor = '{ amr: [mfa] }'): Promise<Map<string, string>> =>
    v04App('v04-actors', target, [
        {
            file: 'model/directory.esdm.yaml',
            from: '    esdm-extensions.io/acting-as: refuse\n',
            to: '    esdm-extensions.io/acting-as: refuse\n    esdm-extensions.io/needs-factor: "true"\n',
        },
        { file: 'wiring/auth.yaml', from: '    actors: roles\n', to: `    actors: roles\n    factor: ${factor}\n` },
    ]);
