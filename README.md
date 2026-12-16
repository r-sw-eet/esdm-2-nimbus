# esdm-2-nimbus

Version: v0.6.1 (blueprint 0.6: recurring jobs, mail content, outbound webhooks, live app events, model versioning,
exports and imports, personal data export, notifications, custom code stubs, telemetry and an agent MCP server)

Implements blueprint 0.6
([esdm-extensions/blueprint](https://github.com/r-sw-eet/esdm-extensions/blob/main/blueprint/BLUEPRINT.md)).

## The ESDM generator family

| Generator | Language / framework                                                     | Repository                                                     |
|-----------|--------------------------------------------------------------------------|----------------------------------------------------------------|
| symfony   | PHP / Symfony 7                                                          | [esdm-2-symfony](https://github.com/r-sw-eet/esdm-2-symfony)   |
| nimbus    | TypeScript / Nimbus                                                      | [esdm-2-nimbus](https://github.com/r-sw-eet/esdm-2-nimbus)     |
| python    | Python / Django                                                          | [esdm-2-python](https://github.com/r-sw-eet/esdm-2-python)     |
| rust      | Rust                                                                     | [esdm-2-rust](https://github.com/r-sw-eet/esdm-2-rust)         |
| opencqrs  | Java / Spring + [spec repo](https://github.com/r-sw-eet/esdm-extensions) | [esdm-2-opencqrs](https://github.com/r-sw-eet/esdm-2-opencqrs) |

Conformance benchmark: esdm-bench.

A Deno/TypeScript code generator that consumes an [ESDM](https://www.esdm.io/) model (core kinds plus the state-machine,
FEEL and BPMN-mapping extension proposals) and emits a complete, runnable event-sourced application on the **Nimbus**
(`@nimbus-cqrs`) stack, with a choice of event store: **[EventSourcingDB](https://www.eventsourcingdb.io/)** or
**[PostgreSQL](https://www.postgresql.org/)** (read models on **MongoDB** either way). A model can be written directly
as ESDM, or authored as BPMN and mapped down to ESDM first (proposal 2001).

It implements the [esdm-extensions](https://github.com/r-sw-eet/esdm-extensions) proposals and the
`esdm-extensions.io/*` annotation namespace, and is the sole owner of the `nimbus-eventsourcingdb` and `nimbus-postgres`
targets. It is **self-contained** — it carries its own example models and depends on no sibling repo. The one external
tool it needs is the upstream `esdm` lint CLI (third-party, not bundled — see [Prerequisites](#prerequisites)).

## Stack

The generator itself runs on Deno; the **emitted** apps run on this stack (linked to upstream docs — no local doc mirror
is kept):

| Layer                | Technology                                                                                                                                     |
|----------------------|------------------------------------------------------------------------------------------------------------------------------------------------|
| Model / input format | [ESDM](https://www.esdm.io/) + [esdm-extensions](https://github.com/r-sw-eet/esdm-extensions) proposals 0001-0020, 1001-1009                   |
| Generator runtime    | [Deno](https://deno.com/) · [TypeScript](https://www.typescriptlang.org/)                                                                      |
| Generated app        | [Nimbus](https://nimbus.overlap.at/) (`@nimbus-cqrs`) · [Hono](https://hono.dev/) HTTP                                                         |
| Event store          | [EventSourcingDB](https://www.eventsourcingdb.io/) (`nimbus-eventsourcingdb`) or [PostgreSQL](https://www.postgresql.org/) (`nimbus-postgres`) |
| Read side            | [MongoDB](https://www.mongodb.com/) projections + query API                                                                                    |

## Pipeline

```
BPMN            ESDM YAML  ──esdm lint──▶  parse + wire model  ──FEEL gate──▶  Nimbus adapter  ──▶  generated/nimbus-esdb/
(authoring/) ─▶ (model/)     (structure)   (framework-agnostic)  (guards bind    (the only stack-
 bpmn-2-esdm                                                      to real fields) aware layer)
```

- **BPMN map** (optional, proposal 2001) — [bpmn-2-esdm](https://github.com/r-sw-eet/bpmn-2-esdm), a separate tool,
  decomposes BPMN authored under `authoring/` into ESDM `model/*.yaml` (core + 0001 state machines + 0002 FEEL guards).
  It writes stack-agnostic ESDM, so it is shared by every generator in the family rather than reimplemented in each;
  this repo's own copy moved there. ESDM remains the generator's input.
- **Lint gate** — shells out to the upstream `esdm` CLI (`ESDM_BIN`, `tools/esdm`, or `PATH`); an invalid model never
  reaches generation.
- **Model** — raw YAML documents are grouped by `kind` and wired into a resolved graph (command → event, event →
  aggregate, read model → events, query → read model, policy → both ends).
- **Gates**: every rule of the proposals is checked before anything is written, and the names and types of every FEEL
  expression are checked against the schemas around it. Each finding is one line, `error <code>: ...` or
  `warning <code>: ...`, with the code of its proposal (`0005 E3`), or `core` for a wrong reference. One error stops the
  generation.
- **Adapter** — emits the write side (pure deciders with 0001/0002 guards compiled to TypeScript, event-store append
  with concurrency preconditions), the read side (MongoDB projections + query API), the app bootstrap (Hono HTTP,
  compose stack, Dockerfile), and the **domain-console contract** (proposal 1003: `/_dev/catalog|bpmn|events`, only with
  `DEV_CONSOLE=true`; the generated `compose.override.yaml` sets it for local work, `compose.yaml` does not), consumed
  by the stack-agnostic `esdm-vue-reader` viewer. Two targets share this emission and differ only in the store:
  `nimbus-eventsourcingdb` appends to EventSourcingDB (1.3.0 or newer, over its v2 API: a proxy in front of it lets the
  HTTP method `QUERY` through) and projects via Nimbus event observers; `nimbus-postgres` appends
  to a Postgres `eventstore` table (global order = the `id` bigint, unique `(aggregate, aggregate_id, playhead)` as the
  concurrency guard) and projects via a subscription engine with durable cursors in the MongoDB collection
  `subscriptions`: the same architecture as the sibling Symfony/patchlevel generator.

Proposals 0002, 0006, 0007, 0009 and 0010 are compiled only when a model opts in. 0008 applies to every query: each one
answers `{ items, total }`, and lists page at 50 by default.

| Proposal | Opt-in                                                 | Emits                                                                         |
|----------|--------------------------------------------------------|-------------------------------------------------------------------------------|
| 0002     | `lang: feel` on an aggregate, policy or event handler  | invariants judged in the write, constraints before a command or a call        |
| 0006     | `process-manager` with `esdm-extensions.io/lang: feel` | `src/process/`: instance documents in MongoDB, timers, outbox, store feed     |
| 0007     | `dynamic-consistency-boundary` with FEEL criteria      | `src/write/boundaries.ts` + `boundaryStore.ts`: read position, bounded append |
| 0008     | every query; FEEL constraints with `lang: feel`        | `src/shared/query.ts`: parameters, constraints, sort copies, `{items,total}`  |
| 0009     | read model of kind `search-index`                      | the same runtime: words, typos, synonyms, facets, distance, hits              |
| 0010     | wiring files in `external-systems/{inbound,outbound}/` | `src/external/`: HMAC/bearer webhook routes, typed calls with retry, handlers |

### Concurrency and odd input

nimbus is the reference the other generators of the family compare against, so the write path's contract is fixed here
(`src/write/decide.ts`, emitted per store):

- **Decide on a version, append on that version.** A mutate handler replays its subject and keeps the version it read:
  on EventSourcingDB the id of the subject's newest event, on PostgreSQL its playhead. The append carries exactly that
  as precondition (`isSubjectOnEventId` / `isSubjectOnPlayhead`); a subject without events carries `isSubjectPopulated`.
  A create keeps `isSubjectPristine`; a create on a subject that already has events answers `409 SUBJECT_NOT_PRISTINE`
  ("Subject /<root>/<id> already has events") on both stores.
- **A lost race re-decides.** When the subject moved between read and append, the handler reads again and decides again,
  at most 3 times, with a short jittered pause. The second decision sees the first one's event, so 16 racing check-outs
  of one copy give one 200 and fifteen `409 ILLEGAL_TRANSITION` ("check-out-copy is not allowed while \"on-loan\"").
  After 3 lost races the answer is `409 CONCURRENCY_CONFLICT` (`"<command> lost 3 concurrent
  writes"`), which a client
  retries. 0007 boundary writes use the same loop.
- **A lost race is not a refusal.** Process managers keep such a command in the outbox and policies retry the event;
  only a domain refusal (any other 4xx) is final. A process manager steps each instance in its own queue and sends the
  outbox after the commit, so one slow command never holds back the timers of other instances. A command that stays in
  the outbox is sent again after a pause that doubles from 500 ms up to 30 s, not on every timer tick.
- **The outbox of an instance goes out in order.** A command that waits for its retry or just failed holds back the ones
  behind it, so a later command never meets an aggregate its predecessor has not changed yet. A transient failure (a
  lost race, an unreachable store) is retried without end and does not count. Any other failure counts: after 3 the
  instance halts with a critical log, keeps what it owes and takes no further event or timer, while other instances go
  on. `GET /health` reports `processes: HALTED` and lists them under `haltedProcesses` (process, instance, error).
- **A reaction's command takes effect once.** A policy and a process manager name every command they send
  (`causationid`: `<policy>:<event id>:<index>`, or the outbox id) and the stores keep that name with the events the
  command wrote (EventSourcingDB: `data.nimbusMeta.causationid`, PostgreSQL: column `causation_id`, part of the hash
  chain). A mutate handler that finds the name among the subject's events answers as done without a new event, also
  after the aggregate moved on. A create of a reaction mints its id as the UUIDv5 of that name, so the command sent
  again meets its own subject and answers with the same id. So an event handled again after a crash before the cursor
  moved, or an outbox command sent again, changes nothing. A command over HTTP never carries a `causationid`; a create
  without one mints a UUIDv7, so later ids sort later.
- **Odd input is a 4xx.** A command body that is empty or not JSON answers `400 INVALID_BODY`. An id that is not a plain
  subject segment (ASCII letters, digits, `_` and `-`: what EventSourcingDB accepts, on both stores) is never sent to
  the store: a mutate reads it as an unknown subject
  (`409 ILLEGAL_TRANSITION "<command> is not allowed while \"undefined\""`), a create with such a caller-assigned id
  answers `400 INVALID_ID`, and so does one of more than 200 characters. A body above 1 MiB is `413 BODY_TOO_LARGE`, one
  that is not UTF-8 is `400 INVALID_BODY`.
- **One image, two roles** (1001 M16). `APP_ROLE=api` serves HTTP, `APP_ROLE=worker` runs every subscription and the
  process engine, `all` both (local debugging only); an unset role exits 64, a store set up wrong exits 78 at boot. The
  compose runs `api` and `worker` from one image tag. The api answers `/health` from the stores, never from the worker.
  A store host name that does not resolve at boot (`ENOTFOUND`, or `EAI_AGAIN`, which a stopped compose service answers)
  is a configuration error.
- **A new release** changes rows and tables only where something is missing (blueprint R8-2, R8-6). When the search
  words or sort orders of a read model are defined otherwise, its worker rewrites the rows in batches before it starts,
  and goes on there after a restart. Stop the old worker first. Until that is done, and until every subscription has its
  start, the api answers `503` with the code `STARTING`; `/health` answers all the time, and `/health/ready` 200 once
  both are up. On PostgreSQL stop an app generated before 0.3 before the new one starts, once: it misreads rows while
  columns are added.
- **A stored event that breaks its schema is never applied.** Every subscription checks the payload of an event it takes
  against that type's data schema (`src/events.ts`) in its counted key step: three attempts and it halts.
- **Subscriptions halt, never skip.** Every projection, policy, process-manager feed and outbound handler runs on one
  runner (`src/shared/subscription.ts`, the same on both stores): a transient failure (a lost race, an unreachable
  store, a closed stream) is retried until it passes and neither counts nor forgives; any other one counts, durably in
  the `subscriptions` collection, and the third halts. Reading the feed, decoding an event and working out its key fall
  under the same rule. A feed the store closes reconnects from the cursor, so it never ends on its own. A halt survives
  a restart; `ops retry <subscription>` or `ops skip <subscription> <eventId>` (run in the worker image) ends it within
  seconds, without a restart. `GET /health` reports `subscriptions: HALTED`, `GET
  /health/subscriptions` every
  subscription with the oldest stuck event of all lanes in flight. `ops status` shows the same; the worker's healthcheck
  is `ops status --alive`, so a halt never restarts the container. The health routes are for the operator: a public
  proxy passes on only `/health/ready`.
- **Every subscription keeps a durable cursor** in the MongoDB `subscriptions` collection, on both stores; the cursors
  of the previous release are carried over once. A reaction (policy, feed, handler) started for the first time begins at
  the end of the log, so history is never dispatched again; a projection starts at the beginning. Events of one key
  apply in log order, up to 16 of different keys at once; the cursor moves over the gap-free prefix at most every 100
  ms. Events behind the cursor may be handled again after a restart: rows carry `_position`, and a row write lands only
  over an absent or older position (`src/shared/rows.ts`), so a row is never set back.
- **`modules.json`** at the app root maps every module of the 1001 module map to the files that hold it, with the
  operator-visible names; `esdm-extensions/conformance/modules.py check <app> --mode enforce` checks it.
- **A policy is ordered by the aggregate its command acts on**, not by the subject of the event it handles: the events
  whose commands go to one aggregate are handled in log order, one at a time, other targets side by side. The key is the
  value the policy's mapping gives the command's identity field (`src/policies/<name>.policy.ts`, `key<Name>`). A
  command that mints its target (a create without an identity in its data) acts on a new subject no other event acts on,
  so such a policy keeps order per source subject and handles different sources side by side.
- **An anchor event replaces its row in one write** (sort copies and search words included), so the row is never out of
  sight; a delete is one write.
- **The vocabulary of a search index is the words its rows hold now.** The search reads the words from
  `<collection>_vocabulary` (0009 prefix cutting asks whether any row holds a word), cached per isolate against a
  version document that moves with every change of the word set. A searched row is written through `src/shared/query.ts`
  `writeWords`: it reads the row's stored words, writes the row, adds the words the row gained and drops each word it
  gave up once no row holds it (checked on the rows' own word index, so no count can drift). A drop marks the word first
  and deletes it only if the mark is still there; a row that takes the word in between clears the mark. A failed attempt
  settles all of the row's words again on its retry, and the start makes the vocabulary equal to the rows before the
  projections write.
- **Search reads leave the work to MongoDB.** Without words the store orders by the stored sort copy, pages, counts and
  groups the facet counts; nearest-first ranks by a store-side distance and only rows that can reach the page are ranked
  again in JS. With words, candidates carry only the matching stored words, and the page's rows come whole afterwards. A
  sort by distance without `near` is refused before the store is asked. The whole rows are read under the filter and the
  words that admitted them, so a row that left either in between is not on the page; total and facets stay as scored. A
  facet counts strings only (a string or the strings of a list, 0009 E4), the same in the store and in JS.
- **Read-model indexes come from the queries.** Every field a 0008 constraint compares (on a search index only the
  equality-like comparisons) and the key a one-row lookup reads leads an index of the read model's collection, so
  constraint filters run in MongoDB on an index instead of scanning the collection.

The wiring directory is found next to the model (`<model>/external-systems` or `<model>/../external-systems`) or given
with `--wiring`.

The model layer is framework-agnostic; `src/adapter/nimbus/` is the only place that knows the target stack. Hand-written
code has one place in a generated app: the stubs of proposal 1005. The annotation `esdm-extensions.io/custom` on a command
or a policy names a stub, the generator writes its body once to `custom/` and never overwrites it after you changed it
(`deno task custom` shows and resets stubs). Everything else changes by changing the model and generating again, never by
editing the output; side effects are calls and webhooks of the model, or a consumer of the event stream.

## Prerequisites

- **[Deno](https://deno.com/) 2.x** — the generator runtime. There is no `package.json` or `node_modules`: dependencies
  resolve from JSR/npm through Deno's global cache, pinned by the committed `deno.lock`. A clone just runs
  `deno task …`.
- **The upstream `esdm` CLI** — the lint gate shells out to it (`esdm lint`), so an invalid model never reaches
  generation. It's third-party and **not** committed to this repo. Easiest is to run **`scripts/fetch-esdm.sh`**, which
  downloads the pinned version into `tools/esdm` (gitignored) for your OS/arch and checksum-verifies it. Otherwise
  install it from the [esdm install guide](https://www.esdm.io/getting-started/installing-esdm/) and make it
  discoverable via `tools/esdm`, `ESDM_BIN=/path/to/esdm`, or `esdm` on your `PATH`. To generate without it at all, pass
  `--skip-lint`, which skips only that external lint: the generator's own gates (0001 rules, FEEL, boundaries, process
  managers, mappings, queries, wiring) always run.

## Usage

```sh
# optional: author as BPMN, map authoring/*.bpmn → model/*.yaml first (proposal 2001)
bpmn-2-esdm path/to/app     # https://github.com/r-sw-eet/bpmn-2-esdm

# app dir contains esdmgen.yaml + model/*.esdm.yaml
deno task gen path/to/app --target nimbus-eventsourcingdb [--skip-lint] [--strict]
deno task gen path/to/app --target nimbus-postgres          # PostgreSQL event store instead of EventSourcingDB

# list targets
deno task targets
deno task targets --json    # name, description, slug - what esdm-studio reads
```

`--skip-lint` bypasses only the external `esdm` structural lint (use when the `esdm` binary is unavailable); the
generator's own gates still run; `--strict` (or `lint: { strict: true }` in `esdmgen.yaml`) makes the warnings of both
errors.

`esdmgen.yaml`:

```yaml
target: nimbus-eventsourcingdb
model: model
out: generated
options:
    appName: my-app
    rules:
        lang: feel # every rule text of the model is FEEL (0002)
```

A key that nothing reads is a warning. `wiring` names the folder of the external systems when it is not beside the
model, and `options.reactions` has the mappings of policies (0005).

Each target writes into its own subdirectory (`generated/nimbus-esdb/`, `generated/nimbus-postgres/`). Run the emitted app
with `docker compose up -d --build` inside that directory. Every service of the stack has `restart: unless-stopped`, and
the stores keep their data on the named volumes `eventstore-data` and `readstore-data`, so a restart of the host or of
one container loses nothing. That is the local stack: `compose.override.yaml` has a known secret and opens the stores on
127.0.0.1. To deploy, set `ESDB_API_TOKEN` (32 characters or more) or `POSTGRES_PASSWORD` and run
`docker compose -f compose.yaml up -d --build`; without the variable compose refuses. The README of each app has the
rest.

## Development

```sh
deno task test              # the core tier, against real stores that it starts and removes
deno task test --full       # both tiers: core and full
deno task test tests/processLive_test.ts --filter "part of a test name"   # one test
deno lint && deno fmt
scripts/examples.sh --check # smoke gate: generate every example app from examples/
scripts/conformance-full.sh # both conformance levels: C4 (golden replay) per app, then level 2
```

`deno task test` needs Docker: `scripts/stores.sh` starts PostgreSQL, EventSourcingDB and MongoDB with their data in
memory and removes them after the run. To keep them between runs, `eval "$(scripts/stores.sh up)"` once and
`scripts/stores.sh down` at the end. The tests of the full tier are skipped without `--full`. A line
`// blueprint-test: <ID>` above a test names its entry in the test catalog of `../esdm-extensions/blueprint/tests.md`.

The MongoDB driver has no life time of a connection. The generated apps set its idle time to 30 s instead.

`scripts/conformance-full.sh [app ...]` (default todo, directory, search, library) runs C4
(`scripts/conformance.sh <app>`, ports 1811x) and then level 2, the load conformance of the sibling `../esdm-bench`
(`esdm-bench conform --target <t>`, ports 18170/18179) on both targets: concurrent writers, search narrowing, read-model
indexes, odd inputs. Every target must pass both. Exit code 0 on a pass, 1 on a failed check. `L2_ONLY=1` skips C4.

## Layout

| Path                       | Role                                                              |
|----------------------------|-------------------------------------------------------------------|
| `src/model/`               | documentLoader, modelFactory, types — parse ESDM → resolved model |
| `src/feel/`                | FEEL lexer, parser, validator (proposal 0002)                     |
| `src/lint/esdmLinter.ts`   | the `esdm lint` gate                                              |
| `src/adapter/nimbus/`      | the only stack-aware layer — emits the Nimbus app                 |
| `src/cli/` + `src/main.ts` | CLI entrypoints (`generate`, `targets`)                           |
| `src/support/str.ts`       | naming helpers                                                    |
| `examples/`                | self-contained example models (source tracked, output gitignored) |

The `esdm-extensions.io/*` annotation namespace is owned by the
[esdm-extensions](https://github.com/r-sw-eet/esdm-extensions) spec repo, never by a codegen — contract changes (e.g.
the 1003 domain-console surface) go through a proposal amendment there first.

## License

MIT © 2026 Ralf Süss
