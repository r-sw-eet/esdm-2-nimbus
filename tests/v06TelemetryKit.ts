// The apps of the telemetry tests (1006): a small ticket desk generated with or without `telemetry: signals`.

import { generateApp } from './v06Kit.ts';
import type { TargetName } from './family.ts';

/** A ticket is opened at a public door, a policy acknowledges it, a read model lists both states. */
export const DESK = `apiVersion: schema.esdm.io/core/v1
kind: domain
name: desk
metadata:
  annotations:
    esdm-extensions.io/lang: feel
---
apiVersion: schema.esdm.io/core/v1
kind: bounded-context
name: support
scope: { domain: desk }
---
apiVersion: schema.esdm.io/core/v1
kind: aggregate
name: ticket
scope: { domain: desk, boundedContext: support }
identifiedBy: { source: state, field: id }
state:
  type: object
  properties:
    id: { type: string }
    title: { type: string }
    status: { type: string, default: open }
  required: [id, title, status]
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: opened
scope: { domain: desk, boundedContext: support, aggregate: ticket }
data:
  type: object
  properties:
    id: { type: string }
    title: { type: string }
  required: [id, title]
---
apiVersion: schema.esdm.io/core/v1
kind: event
name: acknowledged
scope: { domain: desk, boundedContext: support, aggregate: ticket }
data:
  type: object
  properties:
    id: { type: string }
  required: [id]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: open-ticket
scope: { domain: desk, boundedContext: support, aggregate: ticket }
metadata:
  annotations:
    esdm-extensions.io/lifecycle: create
data:
  type: object
  properties:
    id: { type: string }
    title: { type: string }
  required: [id, title]
publishes: [opened]
---
apiVersion: schema.esdm.io/core/v1
kind: command
name: acknowledge-ticket
scope: { domain: desk, boundedContext: support, aggregate: ticket }
metadata:
  annotations:
    esdm-extensions.io/lifecycle: mutate
data:
  type: object
  properties:
    id: { type: string }
  required: [id]
publishes: [acknowledged]
---
apiVersion: schema.esdm.io/core/v1
kind: policy
name: acknowledge-on-open
scope: { domain: desk }
deliveryGuarantee: at-least-once
handles:
  - { boundedContext: support, aggregate: ticket, event: opened }
emits:
  - { boundedContext: support, aggregate: ticket, command: acknowledge-ticket }
---
apiVersion: schema.esdm.io/core/v1
kind: read-model
name: tickets
scope: { domain: desk, boundedContext: support }
paradigm: tabular
schema:
  type: object
  properties:
    id: { type: string }
    title: { type: string }
    status: { type: string }
  required: [id, title, status]
projections:
  - { boundedContext: support, aggregate: ticket, event: opened, rule: Insert a row with id and title, status open. }
  - { boundedContext: support, aggregate: ticket, event: acknowledged, rule: Set status to acknowledged. }
---
apiVersion: schema.esdm.io/core/v1
kind: query
name: list-tickets
scope: { domain: desk, boundedContext: support }
readModel: tickets
result:
  type: array
  items: { type: object }
`;

/** The CLI name of a target of the live kit. */
export const CLI_TARGET: Record<TargetName, string> = {
    'nimbus-esdb': 'nimbus-eventsourcingdb',
    'nimbus-postgres': 'nimbus-postgres',
};

const copyTree = async (from: string, to: string): Promise<void> => {
    await Deno.mkdir(to, { recursive: true });
    for await (const entry of Deno.readDir(from)) {
        if (entry.isDirectory) await copyTree(`${from}/${entry.name}`, `${to}/${entry.name}`);
        else await Deno.copyFile(`${from}/${entry.name}`, `${to}/${entry.name}`);
    }
};

/**
 * The files of an app generated through the CLI with the given `esdmgen.yaml` options: from the YAML of one model
 * file, or from a copy of an example folder (its `model/` and wiring folders).
 */
export const appFiles = async (
    source: { yaml: string } | { folder: string },
    target: string,
    options: string,
): Promise<Map<string, string>> => {
    const dir = await Deno.makeTempDir({ prefix: 'esdm-v06-telemetry-' });
    try {
        if ('yaml' in source) {
            await Deno.mkdir(`${dir}/model`);
            await Deno.writeTextFile(`${dir}/model/desk.esdm.yaml`, source.yaml);
        } else {
            await copyTree(source.folder, dir);
            await Deno.remove(`${dir}/generated`, { recursive: true }).catch(() => {});
            await Deno.remove(`${dir}/esdmgen.yaml`).catch(() => {});
        }
        await Deno.writeTextFile(`${dir}/esdmgen.yaml`, options === '' ? '' : `options: ${options}\n`);
        const generated = await generateApp(dir, target);
        if (generated.code !== 0) throw new Error(generated.log.join('\n'));
        return generated.files;
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

/** Replaces the files the live kit generated with the given ones (the kit knows no generator options). */
export const useFiles = (files: Map<string, string>) => (own: Map<string, string>): void => {
    own.clear();
    for (const [path, text] of files) own.set(path, text);
};
