# Architecture (agent code map)

Terse orientation map so an agent can jump straight to the right file instead of
re-exploring the tree each task. The README is the *usage* doc (how a game consumes
the library); this is the *internal* map. Keep it current — see AGENTS.md.

## What this is

An engine-agnostic Entity/Component/System core backed by shared memory
(`@daneren2005/shared-memory-objects`). No game concepts (factions, terrain, etc.).
Components store data in typed-array blocks inside one shared `MemoryHeap`, so
`EntityWorkerSystem` update functions can run off-thread in a Web Worker over the same
memory. Public surface is re-exported from `src/index.ts`; the worker-only surface
from `src/worker.ts` (the `/worker` subpath).

## Commands

- `npm run type-check` — `tsc --noEmit`
- `npm run lint` — oxlint (prod config); `npm run lint:fix` to autofix
- `npm test` — vitest (`vitest run`); worker tests use `@vitest/web-worker`
- `npm run bench` — reproducible Vitest benchmarks at 1k/10k/100k entities; set `ECS_BENCH_SIZES` to a comma-separated subset for a smoke run
- `npm run build` — vite build + `.d.ts` emit
- `npm run unpack-save -- <save.json> [--out <file>]` / `npm run pack-save -- ...` — expand a save's packed entity strings (keeping `entityDefinitions`) or re-pack them with its own definitions; overwrite in place by default
The save commands run `scripts/pack-save.ts` and `scripts/unpack-save.ts` directly in Node or compile with scriptc. Both use `scripts/save-file.ts` for argument parsing and JSON I/O and `src/entity-compression.ts` for the save format.
Run type-check and lint after every edit (AGENTS.md).

## Code map (`src/`)

| File | Responsibility |
| --- | --- |
| `index.ts` | Public barrel (main-thread entry). |
| `worker.ts` | `/worker` subpath barrel — only what runs in a worker, keeps worker bundles tiny. |
| `world.ts` | `BaseWorld<R,C,Cfg,E>`: owns the heap, constant strings, registry pools, atomic eid counter, typed entity Map, systems, clocks, lifecycle, and deferred frees. Selects a readonly scheduler at construction and delegates dispatch after preparing memory. `E` defaults to `BaseEntity<C,Cfg>` and can be a registered wrapper union. `adoptEntity()` validates a worker descriptor, asks the factory for its class wrapper, attaches its blocks, and queues cleanup on failure. Buffer-growth events keep worker heaps synchronized. |
| `entity.ts` | `BaseEntity<C,Cfg>`: immutable eid plus `id`/`type`/`dead` accessors and a component bag; load/save/deferred load, component attach/remove/mutation, and teardown. A factory class wrapper supplies a shared allowed-component set; normal load, deferred load, direct attachment, and worker adoption enforce it. Attached components cache their block views, and teardown defers block/free-hook work safely. |
| `entity-component.ts` | The always-present four-slot `entity` component (`dead`, `isStatic`, immutable `type`, immutable `class`), all worker-visible. Type and class are pointers to interned `ConstantString`s. Exports `DEAD_INDEX`, `STATIC_INDEX`, `TYPE_INDEX`, `CLASS_INDEX`, and `entityDefinition`. Save persists type; class is recovered from that type's template. |
| `constant-string-cache.ts` | `ConstantStringCache`: interns immutable strings (from `@daneren2005/shared-memory-objects`'s `ConstantString`) in the heap and resolves a stored pointer back to its string. `getOrCreate(value)` dedupes so identical values share one allocation; `getString(pointer)` is a Map hit before rebuilding from memory. The main thread creates+interns (`world.constantStrings`); each worker reconstructs its own cache over the same buffers to resolve pointers (a read-only worker decodes with `readConstantString` instead). |
| `shared-random.ts` | `SharedRandom`: lock-free Philox4x32-10 over a 4-slot heap `Uint32Array` (53-bit seed low/high as the key, 64-bit position low/high as the counter). Each draw `Atomics.add`s the position and encrypts it, so concurrent draws never share a counter; one block yields `uint32()` or a 53-bit `next()`. `getState`/`setState` (`{ seed, position }`, position optional) for saves. World owns one (`world.random`), seeded on every `load()`; workers rebuild it from `WorldSharedMemory.random`. |
| `entity-class.ts` | Entity-class constructor/definition types plus `defineEntityClasses`/`defineEntityConfigs` inference helpers. A class maps to one wrapper constructor and an allowed component-key tuple; scoped template config types derive from those definitions. Worker metadata contains component names only, never constructors. |
| `entity-compression.ts` | Save compression: `EntityCompressor`/`compressEntities` pack flat configs that fit a definition (`int`/`uint` with optional step/decimals/offset, `boolean`, bit-exact `float32`, and length-prefixed `string`) into JSON-safe base-45 varint strings, and `decompressEntity`/`decompressEntities` expand them. Configs that don't fit stay objects. Each type gets the next key; a definition listing `types` shares one property list across consecutive keys, stored once under its first key. Only the used definitions are bundled in the save as `entityDefinitions`. Decoding resolves shared definitions to a per-key map, cached per definitions object. |
| `entity-factory.ts` | `EntityFactory<C,Cfg,E>`: maps immutable type → template, merges instance data, resolves immutable class from the template, validates component triggers (against a per-class cached set of forbidden load properties; the registry scan only runs to build the error message), and constructs the registered wrapper with its allowlist. It also creates pre-minted shells for worker adoption and serializes class metadata for entity-creating workers. Classless factories retain the original path. |
| `component-definition.ts` | All the component/registry types: `ComponentDefinition` — a component is built in two required halves, `toBlock(config, entity?)` (worker-safe config→block-values map) + `attach(entity, memory, index, config?)` (accessor over that block); loading is `attach(entity, memory, memory.create(toBlock(config)), config)`, and a worker calls only `toBlock`. `config` lets `attach` seed main-thread-only state kept off the block; adoption passes none. Plus the optional `free(component)` teardown hook, `save(component)`, and `died(component, entity, world)` (fires once on the main thread when the entity dies, before its blocks are freed — see Entity death). `BaseComponent`, `ComponentMap`, `ComponentRegistry`, `RegisteredComponentDefinition`, and the derivations `ComponentsOf` (from `attach`'s return, intersected with `BaseComponent`) / `EntityConfigOf` that infer `C`/`Cfg` from a registry. |
| `component-trigger-index.ts` | `ComponentTriggerIndex`: built once per world, maps each `loadProperty` to the components it triggers (immediate and `loadInFinishLoading` separately). `BaseEntity.load`/`finishLoading` walk the config's keys through it and load the hits in registry order. Internal; not exported. |
| `config-components.ts` | `configComponents(world, config)`: the components a creation config would load once merged with its type template (trigger hits, filtered by the class allowlist). Games use it to build `createsEntities` lists from templates. |
| `component.ts` | `Component<T>` base class an `attach` returns (`new YourComponent(block, index)`): holds `block`/`index` fields, subclass adds prototype get/set over `this.block`. One shared hidden class per component type keeps reads monomorphic/inlinable and construction a single allocation (vs a closure per accessor). `attach` may still return a plain object; the entity layer fills in `block` either way. |
| `memory-component.ts` | `MemoryComponent`: a pool of same-sized blocks in the heap (`create`/`getBlock`/`get`/`set`/`delete`/`clear`). Backed by a `SharedPool` (all bookkeeping in the heap), so a worker can reconstruct a handle over the same pool (`MemoryComponent.fromSharedMemory` / owner's `getSharedMemory()`) and allocate/read blocks off-thread — lockless except a spin-lock guarding rare chunk growth. Backing type is `ComponentTypedArray`. |
| `performance-timing.ts` | `PerformanceTiming`: hooks world events, emits `stats-updated` snapshots (`update` / per-system `run`+`events`+`load` / `events` / world `load`). `load` is busy ms over unpaused wall ms (fraction of a core); per system it spans back to the previous completed run so slow-cadence systems amortize. Accumulates batched worker computation and effect times into one sample per pass, retaining partial totals across flushes. Non-invasive. `autoUpdate: false` plus public `flush()` lets an external reporting clock close all timing windows together, including while paused. |

### Systems (`src/systems/`)

Hierarchy: `System` → `IterableSystem` → `EntitySystem`; `EntityWorkerSystem` extends `System`;
`WorkerSystem` extends `EntityWorkerSystem`.

| File | Responsibility |
| --- | --- |
| `system.ts` | `System<C>` abstract base: fixed-timestep `deltaBetweenRuns`, scoped `withGameTime()`/`gameTime` for opt-in logical dispatch, `update`→`run`, `shouldRun`, `firstRun`, plus the overridable `init`/`finishLoading` startup pair and the `addEntities(batch)` bulk-load hook (no-op base; `EntityBatch` + `forEachInMatchingGroups` live here). `onRunFinished` (fires `world.notifySystemRunCompleted`) and `isCurrentlyRunning()` let the world's deferred free tell when a system is done with memory; `waitForRunToComplete()` (a no-op base, real promise in `EntityWorkerSystem`) lets `world.clear()` await an in-flight run. `createdComponents`, `creationReadComponents`, and optional `creationReadQueries` expose publication access, conservative fallback reads, and separate required-component query lists; only the conflict scheduler inspects them. EventEmitter (systems report a whole run in one emit). |
| `iterable-system.ts` | `IterableSystem<C,T>`: spreads one pass over multiple frames when it exceeds `maxMsPerFrame` (`iterationsPerCheck`, `getIterables`/`updateIterable`). |
| `entity-system.ts` | `EntitySystem<C,T>`: main-thread iteration over entities owning `options.components`; auto add/remove via world events; `entities` Map by eid; `filterEntity` skips static. A sliced multi-frame run remains runnable until its queue drains, and revalidates each queued entity against current membership before updating it. |
| `entity-worker-system.ts` | `EntityWorkerSystem`: runs an `updateFunction` over raw memory blocks, off-thread when Workers + `SharedArrayBuffer` exist, else main-thread fallback. Per-run worker `gameTime` comes from the system's scoped dispatch clock (live world clock under default scheduling). Queries (`required`/`optional`/`not`/`queries`), `addDataToWorld`, callbacks, and the update-function hooks (`init`/`queryChanged`/`preRun`/`entityRemoved`; `queryChanged` receives each changed sub-query's delta before `preRun`). A boolean or typed component list enables `createsEntities`; the list also declares publication access. Under conflict scheduling, a completion stays running until its buffered effects are applied or discarded. Discard frees unpublished blocks; stale-generation replies reclaim their allocations on this path. The default path still applies immediately. The largest / most involved file. |
| `worker-system.ts` | `WorkerSystem<C,W,D>`: an `EntityWorkerSystem` that calls its function **once per run** over the named sub-queries instead of once per entity. It has **no main query** (`required` is forced `[]` and `tracksMainQuery` is false, so `this.entities` is never populated), and `shouldRun()` is always `true` so the `deltaBetweenRuns` cadence drives one run per interval even with zero entities. Reuses the whole EntityWorkerSystem worker/query/`createsEntities`/`addDataToWorld` machinery: the single run function `(world, queries, callbacks)` is wrapped as the update function's `preRun` (per-entity body a no-op) by `toEntityUpdateFunction`. Fresh per-run data is the existing `addDataToWorld(world)` channel (structured-cloned each run, so plain/cloneable). |

### Scheduling (`src/scheduling/`)

| File | Responsibility |
| --- | --- |
| `scheduler.ts` | Public `Scheduler<C>`, `SchedulerContext<C>` (live systems, world `emit`, optional logical `gameTime` and `paused`), and `SchedulerUpdateResult` contracts. Synchronous `update` gets the scaled delta. Optional context `prepareForSystemDispatch()` prepares shared memory for automatic dispatch and returns false during clear/destroy. Optional membership/pause/reset/destroy/completion hooks expose lifecycle boundaries. `SchedulerEffects` (`apply`/`discard`) and optional `prepareEffects`/`beforeClear` hooks let the conflict scheduler buffer worker completion without changing default scheduling or worker messages. The world itself satisfies the context, avoiding a per-update wrapper and stale system-array snapshots. |
| `default-scheduler.ts` | `DefaultScheduler<C>`: the original registration-order `forEach` dispatch loop, including `shouldRun`, dispatch timing events, coarse error handling, and `lastSystemError`. No schedule cache, promises, graph work, or run-tracking allocations. Systems still own cadence, worker dispatch, and iterable continuation. |
| `conflict-scheduler.ts` | Opt-in `ConflictScheduler<C>`: caches access declarations and frozen public `ConflictSchedule<C>` (`order`/`batches` describe dependency levels, not runtime barriers). Each host update queues one node per system with its delta and logical time. Per-component mutation frontiers, creation/reader tails keyed by access snapshot, per-system tails, and an exclusive tail connect conflicts in host-update/registration order, including pending work across frames. A ready queue dispatches independent nodes without waiting for whole batches or updates. Applied completion releases dependents and pumps them in a generation-guarded microtask after worker promises settle, including while paused. Sliced continuations advance at most once per host update while unpaused; during pause, generation-guarded timer tasks continue only active iterable slices until queued work drains, with zero extra delta and no worker polling. Queued nodes retain access snapshots across rebuilds; additions join future updates and removed pending nodes skip after dependencies settle. Missing declarations, boolean creation capabilities, and component-addition workers remain exclusive. Component-list creators have separate execution and publication dependencies: compatible allocation runs overlap, while effects wait for earlier matching membership readers, writers, and creators. A creation bound affects a built-in query only if it can supply every required component; explicit reads and writes remain component-level conflicts. Separate access snapshots prevent an unrelated later creator/reader from hiding older matching work across rebuilds. Captured completion handlers reject old scheduler generations. No fixed-tick engine. |

### Workers (`src/systems/workers/`) and actions (`src/actions/`)

`EntityWorkerSystemConfig.workBatchSize` opts into deterministic incremental passes.
The main thread snapshots entity wrappers in insertion order and advances a fixed number
of positions per scheduled update, skipping removed members and deferring additions.
Each batch completes and publishes independently, releasing conflict dependencies before
the rest of the pass. Worker timing events retain per-batch delivery and carry optional
`{ first, last }` metadata as their second argument; preparation failure closes the attempt.
`PerformanceTiming` sums these into one computation/effect sample per completed pass or
failed attempt, excluding gaps between batches. Clear drops the snapshot and the next
pass starts fresh timing totals. Its original logical clock, delta and injected data stay fixed;
continuation update deltas accumulate toward the next pass. `isCurrentlyRunning()` and
`waitForRunToComplete()` describe the active batch, not unqueued pass work. Pausing drains
queued batches only; clear drops the snapshot. Whole-query preparation remains unbounded.

`workers/entity-work-batch.ts` shares batch selection and pass-world retention between
the real worker and fallback. `preRun` runs once with the full entity list; `preBatch`
runs before every batch with the selected entities. Query deltas refresh block bundles
and named queries per batch. Preparation errors abandon the remaining pass. Opted-in
update functions must tolerate interleaved system writes, refresh live state in `preBatch`,
and avoid retaining component blocks across batch boundaries. WorkerSystem has no main
entity pass and does not expose this option. Unsliced defaults are unchanged.

| File | Responsibility |
| --- | --- |
| `workers/create-entity-system-worker.ts` | `createEntitySystemWorker(self, updateFn, registry?)` — worker entry helper over `HeapWorkerMemory`. Pass the component registry only for a worker that creates entities or adds components (gives it each `toBlock`). `createReadOnlyEntitySystemWorker(self, updateFn)` runs over `ViewWorkerMemory` instead and throws for an update marked `requiresHeap`. Both run the shared `runEntitySystemWorker(scope, updateFn, memory)` loop; with `sideEffects: false` a worker bundles only the memory its helper uses. |
| `workers/worker-memory.ts` | `WorkerMemory` contract: how the runner loads shared memory, resolves blocks/strings/the RNG, adopts grown buffers, and (optionally) adds allocation hooks to a run's world. |
| `workers/view-worker-memory.ts` | `ViewWorkerMemory` (read-only helpers): blocks via `SharedPoolView`, strings via `readConstantString`, the RNG over a `MemoryView` of the buffers. No `MemoryHeap`, pools' allocator, or `ConstantString`; `world.heap`/`allocate` stay undefined. |
| `workers/heap-worker-memory.ts` | `HeapWorkerMemory` (default helpers): rebuilds the full `MemoryHeap`, `MemoryComponent` pools and eid counter, reports buffers it grows back to the main thread, and injects `allocate` plus, with the registry, `buildEntityDescriptor`/`buildComponentDescriptor`. |
| `workers/create-system-worker.ts` | `createSystemWorker(self, runFn, registry?)` / `createReadOnlySystemWorker(self, runFn)` — worker entry helper for a `WorkerSystem`; wraps the single run function via `toEntityUpdateFunction` (run fn → `preRun`) and delegates to `createEntitySystemWorker`. Also the home of the `WorkerSystemRunFunction` type. Worker-safe (no main-thread system imports), so it stays in the `/worker` bundle. |
| `workers/entity-system-web-worker.ts` | Main-thread side of the worker (message plumbing). |
| `workers/entity-system-worker-message.ts` | Message + `EntityEvent`/`SystemEvents` types across the boundary. |
| `workers/query-membership.ts` | `QueryMembership`: a worker-side query list kept from run deltas with a persistent eid index, so a delta costs only its own size. Removal swaps the last member into the gap, so member order is not kept across removals; `entries` is one array for its whole life. |
| `workers/web-worker.ts` | `WebWorker` wrapper. |
| `actions/kill-entity.ts` / `kill-entity-worker.ts` | Mark an entity dead (main / worker side). |
| `actions/create-entity-worker.ts` | `createEntityWorker(world, config, callbacks)`: create an entity from a factory config off-thread (via `world.buildEntityDescriptor`), report the descriptor for the main thread to adopt. |
| `actions/add-component-worker.ts` / `remove-component-worker.ts` | Worker helpers that queue structural changes for the main thread to apply after the run. Addition allocates/writes a block through `world.buildComponentDescriptor`; removal is a descriptor-only callback. |
| `actions/build-worker-entity.ts` | `buildWorkerEntity(config, factoryConfigs, registry, allocator, classes?)`: shared config→descriptor builder. It merges the type template, resolves its optional class, limits allocation to that class's components, and runs each triggered `toBlock`; used by both worker backends. |

## Core data flow

- **Load:** `world.loadEntity(config)` → factory expands immutable `type` → resolves immutable `class` from
  the template → constructs its registered `BaseEntity` subclass → `load` loads each allowed component whose
  `loadProperties` appear in the flat config (deferred
  ones wait for `finishLoading`, run once the whole batch exists) → `addEntity` (Map,
  wires `component-added`/`removed` → systems, emits `entity-added`).
- **Bulk load:** `world.load()` sets `isBulkLoading` while it adds its batch. `entity-added` still fires per entity
  (for game/physics listeners), but system listeners and `component-added`/`removed` rechecks skip while the flag
  is set. Afterwards the world builds one `EntityBatch` from `world.entities` (so entities spawned or removed by
  listeners mid-load count), grouping entities by component-key set, and calls `system.addEntities(batch)` once
  per system. Queries test components once per group via `forEachInMatchingGroups`; `dead`, `filter` and
  `filterEntity` still run per entity, and membership keeps load order. A subclass that overrides
  `checkAddEntity` (or `matchesQuery` on `EntityWorkerSystem`) falls back to per-entity checks.
  `WorkerSystem` uses the `tracksMainQuery` getter (false) rather than overriding `checkAddEntity`, so it
  stays on the fast path.
- **Save:** `entity.save()` merges each component's `save()` (Serialization slice only;
  Config comes back from the factory template) → flat `Cfg`. `world` config is
  `{ entities: Cfg[], gameTime?, playerTime?, timeScale?, random? }`; `random` (`{ seed, position? }`) seeds
  `world.random` before entities load, and omitting it picks a fresh random seed. `entity-compression.ts` (`compressEntities`,
  `EntityCompressor`) can pack configs that fit a per-type definition into ASCII strings. That gives a
  `CompressedWorldConfig` with `entityDefinitions`, and `world.load` expands its strings with
  `decompressEntities` before loading.
- **Update:** `world.update(dt)` → `update-started` → advance player clock → pause gate → scale delta and
  advance game clock → deferred-free promotion + spare-buffer preparation → `scheduler.update(world, dt)` →
  deferred-free timeout check → `update-finished`. The default scheduler dispatches each system's
  `shouldRun`/`update` in registration order. Workers can overlap after dispatch; iterable runs can span updates.
- **Scheduler lifecycle:** `WorldOptions.scheduler` selects an instance (default `DefaultScheduler`), exposed
  readonly on the world. Add/remove hooks run after array mutation and before world membership events; direct
  array edits bypass hooks. Reload/non-pristine clear calls `reset` after system clears; destroy calls its hook
  after destroying systems. `notifySystemRunCompleted` retains the existing free-buffer handling, then calls
  `scheduler.runCompleted`: synchronous return, sliced queue drained, or current-generation worker effects
  applied. Fallback completion can be reentrant during dispatch. Dispatch timing events and PerformanceTiming
  retain their existing meaning. Worker computation timing fires on receipt, and effect timing fires at publication. `prepareEffects` captures the scheduler node before posting a run, so reset cannot associate an old reply with a new node.
  `ConflictScheduler` compiles on membership hooks and automatically dispatches ready dependencies outside
  the host update envelope. Its microtasks and slice timers are canceled on reset/destroy; the optional context dispatch
  preparation keeps spare buffers available; `dispatchAllowed` gates dispatch during async clear,
  and destruction without repeatedly preparing memory for each system in a parallel batch.
  The `paused` accessor calls optional `scheduler.pause(world)` when it becomes true, including direct assignment.
  Paused host updates enqueue nothing and freeze game time, but the conflict scheduler drains queued dependencies and
  buffered effects; active iterable slices yield through timer tasks without advancing either world clock.
  Unpaused iterable continuation and default-scheduler pause behavior remain host-update driven.
  Async clear sets its dispatch gate and calls optional `beforeClear` before awaiting workers so completion cannot start an unawaited run. The conflict scheduler cancels publication dependencies and discards buffered or subsequently returned effects, preventing a deadlock behind a sliced run. This path also awaits creators in a pristine world; default pristine-clear behavior is unchanged. Conflict-scheduled reload also tears down a pristine world with in-flight work, so old unpublished creations cannot enter the new load.
- **Error handling:** user code (an update body, `queryChanged`, `preRun`, `entityRemoved`, an `EntitySystem`'s `updateEntity` /
  `beforeRunIterables`) never aborts a whole run when it throws. Each is wrapped in try/catch: a per-entity failure
  is logged and the run continues with the next entity; a `preRun`/`beforeRunIterables` failure skips that run's
  entity loop entirely. Every failure surfaces on the main thread as a `world.emit('system-error', SystemError)`
  ({ system, error, entityId?, phase? }) — `System.onError` does the log + emit. In a real worker the errors are
  collected during the run and shipped back in the `run-complete` message (`errors: WorkerRunError[]`), then
  `EntityWorkerSystem` replays them through `onError` on the main thread. The world's own coarse try/catch around
  `system.update()` still catches structural (non-user-code) failures and emits the same event with `phase: 'run'`
  (plus the existing `lastSystemError` return).
- **Entity death:** both kill paths funnel through `world.onEntityDied(entity)` via the entity's `death` event —
  the worker path (`killEntityWorker` flags `DEAD_INDEX`, reports a `death` event that `EntityWorkerSystem` replays as
  `entity.emit('death')` on run-complete, before it adopts newly-created entities) and the main-thread `killEntity`
  (emits `death` directly). `onEntityDied` guards on `world.entities.get(eid) === entity` so a second death for the
  same eid in one run (two projectiles, one target) is a no-op, then — while every block is still live (only
  `removeEntity` → `deleteAllComponentMemory` *defers* the free) — it calls each component definition's optional
  `died(component, entity, world)` hook, emits `world.emit('entity-died', entity)`, and finally `removeEntity`. So a
  game reacts to death (spawn drops at the dying entity's position, etc.) with the entity still fully readable, either
  declaratively per component (`died`) or via the world event. A throwing `died` hook can't abort the death: it is
  caught, logged, and surfaced as `system-error` (`phase: 'died'`, `system` = the component name), mirroring the
  update-loop convention. `entity-died` is distinct from `entity-removed`, which fires for *every* removal — including
  `world.load()`/`clear()` teardown — so neither `died` nor `entity-died` fires on reload.
- **Deferred component free:** a component block is never freed the instant its entity dies or its component is
  removed — a freed block can be reused by a newly created entity while another system's worker is still mid-run
  over the old data, corrupting the new entity. Instead `removeComponent`/`deleteAllComponentMemory` call
  `world.deferComponentMemoryFree`, which queues the block — plus the definition's optional `free(component)` hook
  (for anything the component owns beyond its block: a SharedList, child entities) — in the `next` of two rolling
  buffers. The `free` hook runs at the same deferred point as the block delete (in `performFrees`), not the instant
  the entity dies, so a system still mid-run can't observe the resource torn down early. Each update the
  world promotes the pending buffer to `active`, snapshotting into a Set only the systems that are
  `isCurrentlyRunning()` (mid-run over memory we may free). A run that hasn't started yet can't hold the block:
  main-thread systems drop a removed entity immediately, and a worker applies the run's removed-delta (removals
  before adds, so a reused block arrives as a fresh entry) before `queryChanged`/`preRun`/the update loop touch
  memory. Each waited-on system drops out of the Set on its `notifySystemRunCompleted` (fired from `onRunFinished` /
  a worker's `run-complete`). Once the Set empties the blocks are actually freed and the next buffer is promoted. A
  buffer stuck longer than `FREE_BUFFER_STUCK_MS` (10s of unscaled time) warns which system it is waiting on and
  frees anyway rather than leak. `world.load()` doesn't await in-flight worker runs and `clear()` resets their
  `isRunning`, so it collapses all pending frees into `active` waiting on the systems that were mid-run; each is
  released by `notifyAbandonedRunFinished` when its stale-generation reply lands (see `consolidateFreeBuffersForReload`).
- **Clear / reuse:** `world.load()` removes every entity then calls `system.clear()` before loading the new
  batch. `EntityWorkerSystem.clear()` resets `isRunning`, empties its main-thread caches (`entities`,
  `queryEntities`, `queryDeltas`), posts `reset` to drop the worker's persistent lists, and bumps a `generation`
  counter. Each `run` message carries the current `generation` and the worker echoes it on `run-complete`; a
  reply whose generation no longer matches is dropped, so a run still in flight when the world was reloaded can't
  report its events/creations into the new world. A `pristine` flag (true on a fresh or fully-cleared world,
  flipped false the moment any entity is added) lets `load`/`clear` skip this whole teardown when there is
  nothing to tear down.
- **Async `world.clear()`:** tears the world back to a pristine, reusable state and resolves once it is safe to
  reuse. It first awaits `system.waitForRunToComplete()` on every system (only an off-thread `EntityWorkerSystem`
  mid-run returns a real promise; main-thread systems are never truly mid-run between `update()` calls), so no
  worker is still reading memory it is about to free. Then it removes every entity, clears every system, and
  frees **both** deferred-free buffers outright (`freeAllPendingBuffers`) rather than routing them through the
  per-update wait — safe precisely because it already waited. A pristine world resolves immediately.
- **Idempotent entity removal:** `removeEntity(entity)` acts only when that exact instance is the world's current
  value for its eid. Once whole-entity component deletion is scheduled, later removal/death/component-removal calls
  cannot enqueue the same pool indexes or `free` hooks again.
- **System startup (two phases):** `system.init()` resolves once the worker is up — `EntityWorkerSystem` posts
  `init` in its constructor and the worker answers `init-complete`. `system.finishLoading()` then posts `load`
  carrying `getInitData()`'s result plus the pending main/sub-query deltas (flushed from `queryDeltas`); the worker
  applies them to its persistent lists, runs `updateFunction.init` and answers `loaded`, so every loaded entity is
  cached before loading resolves. `queryChanged` never sees the load deltas. A bulk `addEntities` queues nothing in
  `queryDeltas` and flags the next load message to read the membership maps instead. For a real worker, `added` goes
  as transferred `PackedEntities` columns (eids plus one pool-index array per component, `packed-membership.ts`), and
  the worker rebuilds `{ entityId, components }` from its pools; the main-thread fallback keeps the object form. `world.init()`
  awaits both in order, and `world.load()` re-runs `finishLoading` so a reused world re-seeds its workers;
  `load()` stays synchronous but returns that `finishLoading` promise.
- **Sliced load:** `load()` runs a `loadSteps` generator (entities → linking → systems) that yields progress every
  256 entities and after each system. With no `sliceMs` it is drained synchronously; with one, `loadSliced` awaits
  `yieldTo` whenever a slice runs over. `isLoading` makes `update()` a no-op until systems are joined. A later
  `load()`/`clear()`/`destroy()` aborts the active sliced load (`activeLoad`) and resets the loading flags; the aborted
  generator is dropped, never resumed, so its `finally` can't touch the newer load's flags.
  Worker `error`/`messageerror` events emit `system-error` (`phase: 'workerError'`, with an Error rebuilt from the
  event whose stack points at the failing file and line) and reject `init()` on startup failure, including
  failures received before `init()` is called. `createEntitySystemWorker` also listens for worker-global
  `unhandledrejection` events (when the scope supports `addEventListener`) and forwards a cloneable Error in
  an `unhandled-rejection` message, emitted as `phase: 'unhandledRejection'`; it rejects pending startup, but later
  rejections do not settle loading or run-completion promises. The worker's message handler is itself wrapped: a
  throw outside user code during a run replies with a failed `run-complete` (`phase: 'run'`) so the system keeps
  running, and any other message replies with `worker-error` (`phase: 'workerMessage'`), which also rejects
  `finishLoading()` when it was the load. Emitted worker errors keep their original name, message and stack.
- **Constant strings (entity identity):** `entity.type` and `entity.class` are interned once per distinct value
  into the heap as immutable, lockless `ConstantString`s, and the entity block stores only their pointers at
  `TYPE_INDEX`/`CLASS_INDEX`. N entities of one type or class share one allocation. A real worker gets the heap's
  `SharedArrayBuffer`s in its `load` message (`heap: this.world.heap.getSharedMemory()`), wraps them in a read-only
  `MemoryHeap` + its own `ConstantStringCache` (a read-only worker wraps them in a `MemoryView` instead), and exposes `world.getString(pointer)` (injected before every run) so update
  functions resolve `components.entity[TYPE_INDEX]` back to the string — a pointer→string Map hit before ever
  touching memory. `world.load()` also pre-interns every configured type and registered class name (deduped), so a
  worker can resolve known identity values even when no currently-loaded entity uses them. `world.load()`'s re-`finishLoading`
  re-ships the heap; buffers the heap grows afterward reach the worker as `grow-buffer` messages so later pointers
  still resolve. The main-thread fallback
  (`EntitySystemWebWorker`) shares the world's cache directly and ignores both the shipped heap and `grow-buffer`.
- **Off-thread allocation foundation:** the `load` message also ships `sharedMemory` (`getSharedComponentMemory()`):
  one `SharedPoolMemory` per component + the eid counter's and `SharedRandom`'s `SharedAllocatedMemory`. A real worker
  reconstructs a `name → MemoryComponent` registry over the same pools and injects a
  `world.allocate` (`WorkerAllocator`) each run (a read-only worker reads the pools through `SharedPoolView`s and injects
  nothing):
  `allocateEid()` (heap atomic) and `allocateComponentBlock(name, values)` (pushes into the shared pool). The fallback
  mirrors this over `world.registry`/`allocateEid` directly. When a worker's allocation grows the heap, it posts
  `grow-buffer-from-worker`; `EntityWorkerSystem` forwards it to `world.addGrownBuffer`, which adopts the buffer and
  re-emits `grow-buffer` to fan it out to sibling workers. Growth is idempotent: neither the world nor a worker
  replaces a buffer position it already holds (the originating worker ignores the echo of its own buffer). This is the
  substrate for worker-side entity creation (below).
- **Spare-buffer safeguard (why a worker must not grow the heap mid-run):** a `SharedArrayBuffer`'s *bytes* are
  shared but its *object reference* is not — a thread can only obtain one via an async `postMessage`. The heap's
  buffer count, though, lives in shared memory and is bumped atomically the instant any thread grows. So if a worker
  runs out of room mid-run and calls `growBuffer`, it writes pointers (a new pool chunk's `pointerStack` entry) into
  a buffer only it holds; any *other* thread that reads such a pointer before the buffer message arrives dereferences
  `heap.buffers[pos] === undefined` and throws. To prevent this, `world.runUpdate` calls `heap.ensureSpareBuffer()`
  **before dispatching any run** (gated on `needsSpareBuffer`: at least one off-thread `EntityWorkerSystem` with
  `createsEntities` or `addsComponents`). `ensureSpareBuffer` (in shared-memory-objects) grows one empty buffer on the **main thread** if
  none is free (cheap `MemoryBuffer.isEmpty` scan), firing the grow handlers so the `grow-buffer` message is queued to
  every worker *before* its `run` message (postMessage is FIFO) — so a worker's allocations always land in a buffer
  every thread already holds, and no worker ever grows into fresh territory. This is a **best-effort spare of one
  buffer**: a single run that allocates more than a whole empty buffer can still overflow it and force worker-side
  growth. The main-thread fallback never needs this (it allocates on the main thread, where growth fans out inline).
- **Worker-side entity creation:** an update function calls `createEntityWorker(world, config, callbacks)`
  (`actions/create-entity-worker.ts`) with a factory config `{ type, ...overrides }`. The worker builds the entity
  **off-thread** via `world.buildEntityDescriptor` (injected each run; the shared `buildWorkerEntity` in
  `actions/build-worker-entity.ts`): it layers the type's factory template under the overrides, mints an id
  (`world.allocate.allocateEid()`), resolves the template's optional class, and for each allowed, triggered game
  component pushes a block into the shared pool
  (`allocateComponentBlock`) filled by the component's `toBlock(config)` — the worker-safe half of the definition
  (no entity/world access). `entity` and `loadInFinishLoading` components are skipped. It reports
  a `WorkerCreatedEntity` (`{ eid, type, class?, isStatic?, components: { name: index } }`) through
  `callbacks.createEntity`. When completion effects are applied the main thread calls `world.adoptEntity(descriptor)`: the factory
  selects the registered wrapper, then the world builds the `entity` component on the main thread (interning
  identity strings is main-thread-only), and `entity.attachComponent(name, index)` wraps each
  worker-written block via the definition's `attach(entity, memory, index)` half with no config — no block is
  re-allocated (a component's own extra allocations, if any, live in `attach`, so they happen the same way whether
  loaded or adopted). It then `addEntity`s the entity so it joins systems via
  `entity-added` for subsequent dispatches. Two opt-ins gate it: the system's boolean or component-list `createsEntities` (ships the factory
  configs and serializable class allowlists to its worker on load) and the worker entry passing
  passing the component registry to `createEntitySystemWorker` (so the worker has each `toBlock`). Runs identically on the main-thread
  fallback. The descriptor returns the template-derived class key; `world.adoptEntity` asks the main-thread factory
  for that wrapper, validates its component indexes against the allowlist, and attaches without reallocation.
- **Worker update-function hooks:** besides the per-entity body, an `updateFunction` may carry `init`,
  `queryChanged`, `preRun`, and `entityRemoved`. `init(world, data, entities, queries)` runs on every `finishLoading` after the load's
  membership is applied — `world` is an `EntityWorkerSystemInitWorld` (`gameTime` shipped in the `load` message,
  `getString`, `heap`, `random`; no callbacks), `data` comes from the system's `getInitData()` (typed via the `D` param), and the lists
  hold every loaded entity (a `WorkerSystem` run function's `init(world, data, queries)` omits the empty entity list). Its returned `Partial<W>` is merged onto `world`
  every run, so worker-local state (seeded RNG, lookup tables) persists without re-sending. `queryChanged` runs
  before `preRun`, once per sub-query whose membership changed, with its `{ added, removed }` delta (`added` is an
  upsert); a failure is reported and the run continues. `preRun` runs
  once per run before the entity pass; `entityRemoved` runs once per entity that left the system this run.
- **Worker report-back:** update functions write shared memory directly; anything needing
  the main thread goes through `callbacks` — `entityComponentChanged` (`component-property-updated`),
  `entityDied` (`death`), `createEntity` (a `WorkerCreatedEntity` descriptor → `world.adoptEntity`), component
  additions/removals (structural descriptors applied after iteration), plus
  `emitEntityEvent` (per-entity, arbitrary args, structured-cloned) and `emitSystemEvent` (per-run, one array of
  ids, allocation-free).
- **Runtime component changes:** main-thread `loadComponent`/`removeComponent` events recheck affected systems.
  `EntityWorkerSystem.checkAddEntity` upserts even an entity whose membership did not change, so adding/removing an
  optional component rebuilds and re-sends that existing entity's complete component bundle. Worker update functions
  use `addComponentWorker`/`removeComponentWorker`; changes are collected during a stable run snapshot, applied on
  run-complete, and become worker-visible through the next query delta. Addition requires `addsComponents` and
  component definitions in the worker entry; it uses the same spare-buffer safeguard as worker entity creation.

## Conventions / gotchas

- **System access:** generic `SystemConfig<C>` adds optional typed `reads`, `writes`, and `exclusive`.
  Runtime `System.readComponents` exposes declared reads; `EntitySystem` adds its component query and
  `entity`, and `EntityWorkerSystem` adds required/optional/not components from its main and named queries
  plus `entity` (exclusions decide membership, so structural changes to them must be ordered). `reads` adds access outside queries; unknown reads or omitted `writes` reserve the whole
  batch in `ConflictScheduler`. `writes: []` explicitly opts into read-only access. Boolean `createsEntities: true` and
  `addsComponents: true` force `requiresExclusiveScheduling`; a typed `addsComponents: [...]` list is exposed as
  `System.addedComponents` and merged into the system's writes; a typed
  `createsEntities: [...]` list enables parallel creation and adds the built-in `entity` to publication
  access. Query membership conflicts compare every required component of each main/named query against
  the creator's possible components; optional/not keys do not make an otherwise unrelated query conflict.
  Since creation lists are upper bounds, `not` cannot rule out a possible match. Empty/entity-only queries
  observe all creations. Optional `creationReadQueries` metadata is copied on rebuild; built-in systems
  provide it, while custom membership overrides retain `creationReadComponents` fallback. Explicit reads
  outside queries and writes still conflict by component. Creation is a publication write against
  matching membership readers and existing writers, while two creators may compute
  in parallel and publish in order. Existing mutations and other structural/callback effects still need
  truthful `writes` declarations or `exclusive: true`. Default scheduling does not inspect these declarations.

- `world.entities` (and `EntitySystem`/`EntityWorkerSystem` `entities`) are **Maps keyed by
  eid**, not arrays — deletes are O(1) and this replaced the old `entitiesByEid`. Iterate
  with `.forEach`/`.values()`; use `Array.from(...values())` for array methods.
- Every entity always has the `entity` component; game components are partial.
- **Hot path:** reading a component off thousands of entities every frame — hold the block
  (`registry[name].memoryComponent.getBlock(index)`, or the cached `component.block`) and index by exported
  `*_INDEX` constants rather than going through the accessor. `Component`-subclass accessors are prototype
  getters (monomorphic, inlinable), so the gap is far smaller than the old closure accessors, but a raw indexed
  read still wins the tightest loops. See README "Reading components on a hot path".
- `getBlock(index)` allocates a **fresh subarray view every call**, so it is not free. A live component caches
  its view on `component.block` at attach; reuse that rather than re-fetching (`EntityWorkerSystem.buildComponents`
  relies on it, which is what keeps spawn-heavy query-delta building off the main thread's back).
- Worker entry files and anything they import must import from `@daneren2005/shared-memory-ecs/worker`,
  not the root barrel, or the whole library is dragged into the worker bundle.
- Types are the source of truth: a game declares its registry once and `ComponentsOf`/
  `EntityConfigOf` derive `C`/`Cfg`. Never cast to `any` (AGENTS.md).

## Tests

Colocated `__tests__/` dirs; fixtures (sample components, workers, updates) in
`src/__tests__/fixtures/`. Worker/system tests live under `src/systems/__tests__/` and
`src/systems/workers/__tests__/`. Most worker tests use the in-process `@vitest/web-worker`
shim; concurrency regressions use `node-worker-adapter.ts` plus `controlled-node-worker.mjs`
to exercise a real OS thread. `world-invariants.ts` checks live/deferred pool ownership at
quiescent test points. Benchmarks live in `benchmarks/` and have a separate Vitest config.

Directly requested worker runs have no scheduler node; their effects publish immediately, while a reset still discards stale replies.
