// The model of the key ring tests: the data classes example with an `encrypt` secret (bankAccount) and a 0007
// boundary over the personal e-mail, as the 0.5 key ring scenarios use it.

import { DATA_CLASSES } from './v04StoresKit.ts';

const PASSWORD = '    password: { type: string, x-data-class: secret, x-secret: hash }\n';

export const KEY_RING_MODEL = DATA_CLASSES.replaceAll(
    PASSWORD,
    PASSWORD + '    bankAccount: { type: string, x-data-class: secret, x-secret: encrypt }\n',
) + `---
apiVersion: schema.esdm.io/core/v1
kind: dynamic-consistency-boundary
name: one-customer-per-email
metadata:
  annotations:
    esdm-extensions.io/lang: feel
scope:
  domain: crm
  boundedContext: customers
identifiedBy:
  - name: email
    source: command-payload
    field: email
consults:
  - boundedContext: customers
    aggregate: customer
    event: registered
    criteria: event.email = email
invariants:
  - name: one-customer
    rule: count(events) <= 1
`;

/** Throwaway root keys and their key ids (HKDF-SHA256, info esdm/key-id/v1; tests/v05/key-ring.json). */
export const K1 = '01'.repeat(32);
export const K2 = '02'.repeat(32);
export const K1_ID = 'c208b4afadf1a4cb';
export const K2_ID = '2796ba567f2d1da6';
