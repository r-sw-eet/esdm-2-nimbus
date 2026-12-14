// R15-66: a personal file sent with a create belongs to the record the create makes. The door names that record
// before it stores the file, so `forget` of the record erases the file.

import { assert, assertEquals } from '@std/assert';
import { live } from './live.ts';
import { replaceWith, serve, v04App } from './v04DoorsKit.ts';
import { CREATING, png, postParts, storedFiles } from './v04W3DoorsKit.ts';

const PORTAL = 'model/portal.esdm.yaml';
const FORGET = `
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: company-forgotten
scope: { domain: portal, boundedContext: listing, aggregate: company }
data:
  type: object
  properties:
    id: { type: string, x-data-class: none }
  required: [id]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: forget-company
scope: { domain: portal, boundedContext: listing, aggregate: company }
metadata:
  annotations:
    esdm-extensions.io/lifecycle: mutate
    esdm-extensions.io/forget: "true"
data:
  type: object
  properties:
    id: { type: string }
  required: [id]
publishes: [company-forgotten]
`;

const app = await v04App('v04-uploads', 'nimbus-postgres', [
    ...CREATING,
    {
        file: PORTAL,
        from: '    logo: { type: string }\n  required: [id, logo]',
        to: '    logo: { type: string, x-data-class: personal }\n  required: [id, logo]',
    },
    {
        file: PORTAL,
        from: '          esdm-extensions.io/upload-max: 5MB\n  required: [id, logo]',
        to: '          esdm-extensions.io/upload-max: 5MB\n      x-data-class: personal\n  required: [logo]',
    },
    { file: PORTAL, from: 'publishes: [logo-set]', to: 'publishes: [logo-set]' + FORGET },
]);

// blueprint-test: R15-66.create-file-subject
live('a personal file of a create lives under the new record, and forget of the record erases it', {
    targets: ['nimbus-postgres'],
    files: replaceWith(app),
}, async (app) => {
    const api = await serve(app);
    try {
        const created = await postParts(api.url + '/listing/set-company-logo', { logo: png(100) });
        assertEquals(created.status, 200, created.text);
        const id = created.body.id as string;
        assert(typeof id === 'string' && id !== '', created.text);
        const [path] = await storedFiles(app.dir);
        assertEquals(path.split('/').slice(0, 3).join('/'), `_/persons/${id}`);
        const forgot = await fetch(api.url + '/listing/forget-company', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id }),
        });
        assertEquals(forgot.status, 200, await forgot.text());
        assertEquals(await storedFiles(app.dir), []);
    } finally {
        await api.stop();
    }
});
