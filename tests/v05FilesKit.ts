// The app of the download and scan tests (R16-50 to R16-52): a company portal with a public image field and a public
// document field, and a stand-in clamd that answers like the real one.

import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';
import type { Model } from '../src/model/types.ts';
import type { TargetName } from './family.ts';

export const PORTAL = `apiVersion: schema.esdm.io/core/v1
kind: domain
name: portal
description: >-
  A company portal where each company can set its logo and its brochure. The upload is a file at
  the door and a file id in the event. A logo shows inline; a brochure (a document) downloads as an
  attachment.
---
apiVersion: schema.esdm.io/core/v1
kind: bounded-context
name: listing
scope:
  domain: portal
---
apiVersion: schema.esdm.io/core/v1
kind: aggregate
name: company
scope:
  domain: portal
  boundedContext: listing
identifiedBy:
  source: state
  field: id
state:
  type: object
  properties:
    id: { type: string }
    name: { type: string }
    logo: { type: string }
    brochure: { type: string }
  required: [id, name]
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: company-listed
scope:
  domain: portal
  boundedContext: listing
  aggregate: company
data:
  type: object
  properties:
    id: { type: string }
    name: { type: string }
  required: [id, name]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: list-company
description: A company is listed first; the logo and the brochure change a listed company.
scope:
  domain: portal
  boundedContext: listing
  aggregate: company
metadata:
  annotations:
    esdm-extensions.io/lifecycle: create
data:
  type: object
  properties:
    id: { type: string }
    name: { type: string }
  required: [id, name]
publishes: [company-listed]
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: logo-set
scope:
  domain: portal
  boundedContext: listing
  aggregate: company
data:
  type: object
  properties:
    id: { type: string }
    logo: { type: string }
  required: [id, logo]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: set-company-logo
scope:
  domain: portal
  boundedContext: listing
  aggregate: company
metadata:
  annotations:
    esdm-extensions.io/lifecycle: mutate
    esdm-extensions.io/upload-store: local
data:
  type: object
  properties:
    id: { type: string }
    logo:
      type: string
      metadata:
        annotations:
          esdm-extensions.io/upload: image
          esdm-extensions.io/upload-max: 5MB
  required: [id, logo]
publishes: [logo-set]
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: brochure-set
scope:
  domain: portal
  boundedContext: listing
  aggregate: company
data:
  type: object
  properties:
    id: { type: string }
    brochure: { type: string }
  required: [id, brochure]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: set-company-brochure
scope:
  domain: portal
  boundedContext: listing
  aggregate: company
metadata:
  annotations:
    esdm-extensions.io/lifecycle: mutate
    esdm-extensions.io/upload-store: local
data:
  type: object
  properties:
    id: { type: string }
    brochure:
      type: string
      metadata:
        annotations:
          esdm-extensions.io/upload: document
          esdm-extensions.io/upload-max: 10MB
  required: [id, brochure]
publishes: [brochure-set]
---
apiVersion: schema.esdm.io/core/v1
kind: read-model
name: companies
scope:
  domain: portal
  boundedContext: listing
paradigm: tabular
schema:
  type: object
  properties:
    id: { type: string }
    logo: { type: string, metadata: { annotations: { esdm-extensions.io/file: "true" } } }
    brochure: { type: string, metadata: { annotations: { esdm-extensions.io/file: "true" } } }
  required: [id]
projections:
  - boundedContext: listing
    aggregate: company
    event: company-listed
    rule: Insert a row with the id.
  - boundedContext: listing
    aggregate: company
    event: logo-set
    rule: Insert the row when it is missing, then set logo.
  - boundedContext: listing
    aggregate: company
    event: brochure-set
    rule: Insert the row when it is missing, then set brochure.
---
apiVersion: schema.esdm.io/core/v1
kind: query
name: list-companies
description: Public, as every command that sets a file is public; so the files are public too.
scope:
  domain: portal
  boundedContext: listing
readModel: companies
result:
  type: array
  items:
    type: object
`;

/** The model of a YAML text, as the CLI reads it. */
export const portalModel = async (yaml = PORTAL): Promise<Model> => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-files-' });
    try {
        await Deno.writeTextFile(`${dir}/portal.esdm.yaml`, yaml);
        return createModel(await loadDirectory(dir));
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

/** The app of the portal model. */
export const portalApp = async (target: TargetName): Promise<Map<string, string>> => {
    const adapter = target === 'nimbus-esdb' ? new NimbusEventSourcingDbAdapter() : new NimbusPostgresAdapter();
    return adapter.generate(await portalModel(), { appName: 'portal' }).files();
};

/** The bytes a stand-in clamd reports as infected; the real EICAR string stays out of the repo. */
export const INFECTED_MARK = 'INFECTED-TEST-FILE-MARK';
export const SIGNATURE = 'Test.Mark-1';

const indexOf = (all: Uint8Array, part: Uint8Array): number => {
    outer: for (let i = 0; i + part.byteLength <= all.byteLength; i++) {
        for (let j = 0; j < part.byteLength; j++) if (all[i + j] !== part[j]) continue outer;
        return i;
    }
    return -1;
};

/** A clamd on a local port: zPING answers PONG, zINSTREAM reads the frames and finds the mark. Off refuses connections. */
export const fakeClamd = (port = 0) => {
    const seen = { pings: 0, scans: 0 };
    let listener: Deno.TcpListener | null = null;
    let bound = port;
    const serve = async (conn: Deno.Conn) => {
        try {
            const parts: number[] = [];
            const buffer = new Uint8Array(65_536);
            const more = async (): Promise<boolean> => {
                const n = await conn.read(buffer);
                if (n === null) return false;
                parts.push(...buffer.subarray(0, n));
                return true;
            };
            while (!parts.includes(0)) if (!await more()) return;
            const command = new TextDecoder().decode(new Uint8Array(parts.splice(0, parts.indexOf(0) + 1)));
            if (command === 'zPING\0') {
                seen.pings++;
                await conn.write(new TextEncoder().encode('PONG\0'));
                return;
            }
            seen.scans++;
            const body: number[] = [];
            for (;;) {
                while (parts.length < 4) if (!await more()) return;
                const length = new DataView(new Uint8Array(parts.splice(0, 4)).buffer).getUint32(0);
                if (length === 0) break;
                while (parts.length < length) if (!await more()) return;
                body.push(...parts.splice(0, length));
            }
            const found = indexOf(new Uint8Array(body), new TextEncoder().encode(INFECTED_MARK)) !== -1;
            await conn.write(new TextEncoder().encode(found ? `stream: ${SIGNATURE} FOUND\0` : 'stream: OK\0'));
        } catch {
            // the client went away
        } finally {
            try {
                conn.close();
            } catch {
                // closed
            }
        }
    };
    const start = () => {
        listener = Deno.listen({ hostname: '127.0.0.1', port: bound });
        bound = (listener.addr as Deno.NetAddr).port;
        const open = listener;
        void (async () => {
            try {
                for await (const conn of open) void serve(conn);
            } catch {
                // closed
            }
        })();
    };
    start();
    return {
        seen,
        get port() {
            return bound;
        },
        stop: () => {
            listener?.close();
            listener = null;
        },
        start,
    };
};
