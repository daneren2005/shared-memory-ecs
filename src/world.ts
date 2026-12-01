import { EventEmitter } from 'eventemitter3';
import MemoryHeap from '@daneren2005/shared-memory-objects/memory-heap';
import type { GrowBufferData } from '@daneren2005/shared-memory-objects/memory-heap';
import type AllocatedMemory from '@daneren2005/shared-memory-objects/allocated-memory';
import type { SharedAllocatedMemory } from '@daneren2005/shared-memory-objects/allocated-memory';
import type { SharedPoolMemory } from '@daneren2005/shared-memory-objects/shared-pool';
import { MAX_BYTE_OFFSET_LENGTH } from '@daneren2005/shared-memory-objects/utils/pointer';
import MemoryComponent from './memory-component';
import ComponentTriggerIndex from './component-trigger-index';
import ConstantStringCache from './constant-string-cache';
import type BaseEntity from './entity';
import type System from './systems/system';
import type { EntityBatch } from './systems/system';
import EntitySystem from './systems/entity-system';
import EntityWorkerSystem from './systems/entity-worker-system';
import type { WorkerCreatedEntity } from './systems/entity-worker-system';
import type {
	BaseComponent, ComponentDefinitionMap, ComponentMap, ComponentRegistry, ComponentsOf,
	EntityConfigOf, RegisteredComponentDefinition, RegisteredComponentRegistry,
} from './component-definition';
import { entityDefinition, type EntityComponent } from './entity-component';
import EntityFactory from './entity-factory';
import { decompressEntityConfig, type CompressedEntities } from './entity-compression';
import DefaultScheduler from './scheduling/default-scheduler';
import { assignStaggeredPhases } from './scheduling/stagger';
import SharedRandom, { RANDOM_STATE_LENGTH, randomSeed, type RandomConfig } from './shared-random';
import type { Scheduler, SchedulerUpdateResult } from './scheduling/scheduler';

const DEFAULT_HEAP_SIZE = MAX_BYTE_OFFSET_LENGTH;
const FREE_BUFFER_STUCK_MS = 10000;

interface DeferredComponentFree {
	memoryComponent: MemoryComponent
	index: number
	// The definition's free hook, deferred to fire alongside the block free rather than the instant the entity dies.
	free?: () => void
}
// A batch of component blocks queued to be freed, plus the systems that must each finish a run before it is safe to free them
interface QueryKeys {
	required: ReadonlyArray<PropertyKey>
	optional?: ReadonlyArray<PropertyKey>
	not?: ReadonlyArray<PropertyKey>
}
interface WorkerQueryKeys extends QueryKeys {
	queries?: { [name: string]: QueryKeys }
}

interface ComponentFreeBuffer<C extends ComponentMap> {
	frees: Array<DeferredComponentFree>
	waitingSystems: Set<System<C>>
	waitElapsed: number
}

export interface WorldOptions<
	C extends ComponentMap = ComponentMap,
	Cfg = any,
	E extends BaseEntity<C, Cfg> = BaseEntity<C, Cfg>,
> {
	heapSize?: number
	factory?: EntityFactory<C, Cfg, E>
	scheduler?: Scheduler<C>
	// Spreads timestepped systems across slots of this size so related periods don't come due together. Roughly
	// one frame of game time at the speed that matters; systems with a period of one slot or less stay unphased.
	staggerSlotMs?: number
}

export interface WorldConfig<Cfg = any> {
	entities: Array<Cfg>
	gameTime?: number
	playerTime?: number
	timeScale?: number
	// A save's world.random.getState() replays its upcoming values; `{ seed }` alone starts a new stream. Omitted picks a random seed.
	random?: RandomConfig
}

// A save whose entities may be strings packed by compressEntities; load expands them with the bundled definitions.
export type CompressedWorldConfig<Cfg = any> = Omit<WorldConfig<Cfg>, 'entities'> & CompressedEntities<Cfg>;

export type WorldLoadPhase = 'entities' | 'linking' | 'systems' | 'workers';
export interface WorldLoadProgress {
	phase: WorldLoadPhase
	done: number
	total: number
	// Across the whole load, weighted by each phase's typical share of load time.
	fraction: number
}
export interface WorldLoadOptions {
	// Yield after this many ms of work. Omit to load synchronously up to awaiting the workers.
	sliceMs?: number
	// Defaults to scheduler.yield() where it exists, else setTimeout(0).
	yieldTo?: () => Promise<void>
	onProgress?: (progress: WorldLoadProgress) => void
	// Runs once systems hold every entity and their load messages are posted, before worker replies are awaited.
	onEntitiesReady?: () => void
	signal?: AbortSignal
}

const LOAD_PHASES: Record<WorldLoadPhase, { start: number, weight: number }> = {
	entities: { start: 0, weight: 0.6 },
	linking: { start: 0.6, weight: 0.1 },
	systems: { start: 0.7, weight: 0.1 },
	workers: { start: 0.8, weight: 0.2 },
};
const LOAD_CHECK_INTERVAL = 256;

// Shipped to a worker so it can reconstruct handles over this world's shared state (see getSharedComponentMemory).
export interface WorldSharedMemory {
	components: { [name: string]: SharedPoolMemory }
	eidCounter: SharedAllocatedMemory
	random: SharedAllocatedMemory
}

export default class BaseWorld<
	R extends ComponentDefinitionMap = ComponentDefinitionMap,
	C extends ComponentMap = ComponentsOf<R>,
	Cfg = EntityConfigOf<R>,
	E extends BaseEntity<C, Cfg> = BaseEntity<C, Cfg>,
> extends EventEmitter {
	heap: MemoryHeap;
	// Interns entity type names (and any other constant strings) in the heap
	constantStrings: ConstantStringCache;
	// Single heap-backed counter every thread bumps atomically, so eids stay unique whether an entity is created on
	// the main thread or inside a worker.
	private eidCounter: AllocatedMemory;
	private randomMemory: AllocatedMemory;
	// Seeded and shared with every worker; draws from any thread never repeat.
	readonly random: SharedRandom;
	registry: RegisteredComponentRegistry<C> & { entity: RegisteredComponentDefinition<EntityComponent> };
	readonly componentTriggers: ComponentTriggerIndex;
	factory: EntityFactory<C, Cfg, E>;

	// Keyed by eid: entities leave from the middle one at a time (every death), so a Map deletes in constant
	// time while still iterating in insertion order, preserving load/save order.
	entities: Map<number, E> = new Map();
	systems: Array<System<C>> = [];
	readonly scheduler: Scheduler<C>;

	gameTime = 0;
	// Keeps advancing while paused and is never scaled by timeScale (unlike gameTime).
	playerTime = 0;
	timeScale = 1;
	private isPaused = false;
	destroyed = false;
	// True while the world has never been loaded into
	pristine = true;
	// True while load() adds its batch: systems ignore per-entity events and are handed every entity at the end.
	isBulkLoading = false;
	// True until load() has handed every entity to its systems; update() does nothing meanwhile.
	isLoading = false;
	// Only a sliced load outlives the call that started it, so only it can be aborted by a later load() or clear().
	private activeLoad: AbortController | undefined;

	// Two rolling buffers of component blocks awaiting a safe free. New deferrals land in `next`; `active` is the
	// one currently waiting for its systems to each finish a run before its blocks can be reused
	private activeFreeBuffer: ComponentFreeBuffer<C> = { frees: [], waitingSystems: new Set(), waitElapsed: 0 };
	private nextFreeBuffer: ComponentFreeBuffer<C> = { frees: [], waitingSystems: new Set(), waitElapsed: 0 };
	private clearing = false;
	private readonly staggerSlotMs: number | undefined;

	// The entity component is added automatically, so it must not be part of the passed registry.
	constructor(registry: R, options: WorldOptions<C, Cfg, E> = {}) {
		super();

		this.scheduler = options.scheduler ?? new DefaultScheduler<C>();
		this.staggerSlotMs = options.staggerSlotMs;
		this.heap =new MemoryHeap({ bufferSize: options.heapSize ?? DEFAULT_HEAP_SIZE });
		this.constantStrings = new ConstantStringCache(this.heap);
		this.eidCounter = this.heap.allocUI32(1);
		this.randomMemory = this.heap.allocUI32(RANDOM_STATE_LENGTH);
		this.random = new SharedRandom(this.randomMemory.data);
		// load() reseeds; this only covers a world used without one.
		this.random.setState({ seed: randomSeed() });
		// A grown buffer must reach every worker's reconstructed heap so pointers into it still resolve.
		this.heap.addOnGrowBufferHandlers((data: GrowBufferData) => this.emit('grow-buffer', data));

		const inputRegistry = { ...registry, entity: entityDefinition } as ComponentRegistry<C> & { entity: typeof entityDefinition };
		const registry_: Record<string, RegisteredComponentDefinition<BaseComponent>> = {};
		for(let name of Object.keys(inputRegistry)) {
			const definition = inputRegistry[name as keyof typeof inputRegistry];
			registry_[name] = {
				...definition,
				memoryComponent: new MemoryComponent(this.heap, definition.type, definition.size),
			};
		}
		this.registry = registry_ as RegisteredComponentRegistry<C> & { entity: RegisteredComponentDefinition<EntityComponent> };
		this.componentTriggers = new ComponentTriggerIndex(this.registry);

		this.factory = options.factory ?? new EntityFactory<C, Cfg, E>();
		this.factory.setWorld(this);
	}

	// Returns a fresh, unique entity id. Backed by a heap atomic so a worker allocating an entity gets an id that can
	// never collide with one the main thread (or another worker) hands out. First id is 1, matching the old counter.
	allocateEid(): number {
		return Atomics.add(this.eidCounter.data, 0, 1) + 1;
	}
	// Everything a worker needs to reconstruct handles over this world's shared state: one SharedPoolMemory per
	// registered component (so it can allocate/read blocks) plus the eid counter (so it can mint unique ids).
	getSharedComponentMemory(): WorldSharedMemory {
		const components: { [name: string]: SharedPoolMemory } = {};
		for(let name of Object.keys(this.registry)) {
			components[name] = this.registry[name as keyof typeof this.registry].memoryComponent.getSharedMemory();
		}
		return {
			components,
			eidCounter: this.eidCounter.getSharedMemory(),
			random: this.randomMemory.getSharedMemory(),
		};
	}
	// A buffer that was grown inside a worker: adopt it into the main heap (if not already present) and fan it out to
	// every other worker so their heaps can resolve pointers into it. The heap's BUFFER_COUNT is authoritative, so
	// re-adding an already-known position is a harmless overwrite of the same SharedArrayBuffer.
	addGrownBuffer(data: GrowBufferData) {
		if(this.heap.buffers[data.bufferPosition] === undefined) {
			this.heap.addSharedBuffer(data);
		}
		this.emit('grow-buffer', data);
	}

	// Only an off-thread EntityWorkerSystem that creates entities or adds components allocates in a worker, so only
	// then is a pre-fanned-out spare buffer worth keeping. The main-thread fallback allocates on the main thread, where
	// growth fans out inline, so it never needs one.
	private get needsSpareBuffer(): boolean {
		return this.systems.some(system => system instanceof EntityWorkerSystem
			&& system.isWorkerThread
			&& (!!system.options.createsEntities || !!system.options.addsComponents));
	}

	async init() {
		await Promise.all(this.systems.map(system => system.init()).filter(promise => promise instanceof Promise));
	}

	addEntity(entity: E, created = true): E {
		this.entities.set(entity.eid, entity);
		entity.world = this;
		// Any entity in the world means there is state to tear down on the next load/clear.
		this.pristine = false;

		entity.on('component-added', (name: keyof C) => {
			this.addEntityToEntityWorkerSystem(entity, name);
		});
		entity.on('component-removed', (name: keyof C) => {
			this.removeEntityFromEntityWorkerSystem(entity, name);
		});

		if(created) {
			entity.finishLoading();
			this.emit('entity-added', entity);
			entity.on('death', () => {
				this.onEntityDied(entity);
			});
		}

		return entity;
	}
	loadEntity(config: Cfg, created = true): E {
		return this.factory.loadEntity(config, created);
	}
	// Materializes an entity a worker created off-thread (see createEntityWorker): the worker already minted the id and
	// allocated + wrote every game-component block, so this only builds the `entity` component on the main thread
	// (interning its type) and adopts each worker-allocated block by index, then wires it into the world like any new
	// entity. The factory selects the same class wrapper a main-thread load would use.
	adoptEntity(descriptor: WorkerCreatedEntity): E {
		let entity: E | undefined;
		const attached = new Set<string>();
		try {
			for(const name of Object.keys(descriptor.components)) {
				if(!(name in this.registry)) {
					throw new Error(`Worker-created entity contains unknown component ${name}`);
				}
				if(!this.factory.isComponentAllowed(descriptor.class, name)) {
					throw new Error(`Component ${name} is not allowed for entity class ${descriptor.class ?? ''}`);
				}
			}
			entity = this.factory.createAdoptedEntity(descriptor.type, descriptor.class, descriptor.eid);
			entity.loadComponent('entity', { type: descriptor.type, class: descriptor.class, isStatic: descriptor.isStatic }, false);
			for(let name of Object.keys(descriptor.components)) {
				entity.attachComponent(name, descriptor.components[name]);
				attached.add(name);
			}
			return this.addEntity(entity, true);
		} catch(error) {
			entity?.deleteAllComponentMemory();
			for(const name of Object.keys(descriptor.components)) {
				if(!attached.has(name) && name in this.registry) {
					this.deferComponentMemoryFree(this.registry[name as keyof C].memoryComponent, descriptor.components[name]);
				}
			}
			throw error;
		}
	}
	// Replaces the world's contents. Entities load with created = false so no finishLoading runs mid-batch;
	// finishLoading is called on each once the whole batch exists, so cross-entity dependencies can resolve.
	// Without sliceMs everything up to awaiting the workers runs before this returns.
	load(config: WorldConfig<Cfg> | CompressedWorldConfig<Cfg>, options: WorldLoadOptions = {}): Promise<void> {
		this.abortActiveLoad();
		// A pristine world (fresh or just cleared) has nothing to tear down, so skip the per-system clear.
		if(!this.pristine || (this.scheduler.prepareEffects && this.systems.some(system => system.isCurrentlyRunning()))) {
			// clear() drops a worker run's bookkeeping without waiting for it, so the old blocks must outlive that run.
			const abandoned = this.systems.filter(system => system.isCurrentlyRunning());
			// Iterate over a copy since removeEntity mutates `this.entities`.
			for(let entity of Array.from(this.entities.values())) {
				this.removeEntity(entity);
			}
			this.systems.forEach(system => system.clear());
			this.scheduler.reset?.(this);
			this.consolidateFreeBuffersForReload(abandoned);
		}

		// Intern a constant string for every type the factory knows, so a worker can resolve any type - even one no
		// currently-loaded entity uses. Deduped, so the types actually loaded below cost nothing extra.
		for(let type of Object.keys(this.factory.configs)) {
			this.constantStrings.getOrCreate(type);
		}
		for(let entityClass of Object.keys(this.factory.classes)) {
			this.constantStrings.getOrCreate(entityClass);
		}

		// Before entities load, so draws made while loading are part of the restored stream.
		this.random.setState(config.random ?? { seed: randomSeed() });

		this.isLoading = true;
		const steps = this.loadSteps(config);
		if(options.sliceMs === undefined) {
			let step: IteratorResult<WorldLoadProgress, Array<Promise<void>>>;
			try {
				while(!(step = steps.next()).done) {
					options.onProgress?.(step.value);
				}
			} finally {
				this.isLoading = false;
			}
			options.onEntitiesReady?.();
			return this.awaitWorkers(step.value, options.onProgress, options.signal);
		}

		const controller = new AbortController();
		this.activeLoad = controller;
		const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
		return this.loadSliced(steps, options.sliceMs, controller, signal, options);
	}
	private async loadSliced(
		steps: Generator<WorldLoadProgress, Array<Promise<void>>>,
		sliceMs: number,
		controller: AbortController,
		signal: AbortSignal,
		options: WorldLoadOptions,
	): Promise<void> {
		const yieldTo = options.yieldTo ?? defaultLoadYield;
		try {
			signal.throwIfAborted();
			let sliceStart = performance.now();
			let step = steps.next();
			while(!step.done) {
				options.onProgress?.(step.value);
				if(performance.now() - sliceStart >= sliceMs) {
					await yieldTo();
					// An aborted generator is dropped rather than resumed or returned, so its finally can't clobber a newer load.
					signal.throwIfAborted();
					sliceStart = performance.now();
				}
				step = steps.next();
			}
			this.isLoading = false;
			options.onEntitiesReady?.();
			await this.awaitWorkers(step.value, options.onProgress, signal);
		} catch(error) {
			if(this.activeLoad === controller) {
				this.activeLoad = undefined;
				this.isBulkLoading = false;
				this.isLoading = false;
			}
			throw error;
		}
		if(this.activeLoad === controller) {
			this.activeLoad = undefined;
		}
	}
	// Yields progress at each point a sliced load may pause; returns the systems' pending worker replies.
	private *loadSteps(config: WorldConfig<Cfg> | CompressedWorldConfig<Cfg>): Generator<WorldLoadProgress, Array<Promise<void>>> {
		const definitions = 'entityDefinitions' in config ? config.entityDefinitions : undefined;
		const configs: ReadonlyArray<Cfg | string> = config.entities;
		const entities: Array<E> = [];
		this.isBulkLoading = true;
		try {
			for(let i = 0; i < configs.length; i++) {
				entities.push(this.loadEntity(decompressEntityConfig(configs[i], definitions), false));
				if((i + 1) % LOAD_CHECK_INTERVAL === 0) {
					yield loadProgress('entities', i + 1, configs.length);
				}
			}
			yield loadProgress('entities', configs.length, configs.length);

			for(let i = 0; i < entities.length; i++) {
				const entity = entities[i];
				entity.finishLoading();
				this.emit('entity-added', entity);
				entity.on('death', () => {
					this.onEntityDied(entity);
				});
				if((i + 1) % LOAD_CHECK_INTERVAL === 0) {
					yield loadProgress('linking', i + 1, entities.length);
				}
			}
			yield loadProgress('linking', entities.length, entities.length);
		} finally {
			this.isBulkLoading = false;
		}

		// Read back from the world rather than the batch, so entities created or removed by listeners mid-load are
		// reflected. The world was empty beforehand, so no system holds any of these yet.
		const batch = batchByComponents(this.entities.values());
		const systems = this.systems.slice();
		const total = systems.length * 2;
		for(let i = 0; i < systems.length; i++) {
			systems[i].addEntities(batch);
			yield loadProgress('systems', i + 1, total);
		}

		this.gameTime = config.gameTime ?? 0;
		this.playerTime = config.playerTime ?? 0;
		this.timeScale = config.timeScale ?? 1;
		systems.forEach(system => system.alignToPhase());

		// EntityWorkerSystem re-sends its init data here.
		const workers: Array<Promise<void>> = [];
		for(let i = 0; i < systems.length; i++) {
			const loading = systems[i].finishLoading();
			if(loading instanceof Promise) {
				workers.push(loading);
			}
			yield loadProgress('systems', systems.length + i + 1, total);
		}
		return workers;
	}
	private async awaitWorkers(workers: Array<Promise<void>>, onProgress: WorldLoadOptions['onProgress'], signal: AbortSignal | undefined): Promise<void> {
		let done = 0;
		onProgress?.(loadProgress('workers', 0, workers.length));
		const replies = Promise.all(workers.map(async loading => {
			await loading;
			onProgress?.(loadProgress('workers', ++done, workers.length));
		}));
		if(signal) {
			await Promise.race([replies, rejectOnAbort(signal)]);
		} else {
			await replies;
		}
	}
	private abortActiveLoad() {
		if(!this.activeLoad) {
			return;
		}
		this.activeLoad.abort();
		this.activeLoad = undefined;
		this.isBulkLoading = false;
		this.isLoading = false;
	}
	async clear(): Promise<void> {
		this.abortActiveLoad();
		if(this.pristine && !this.scheduler.beforeClear) {
			return;
		}

		this.clearing = true;
		try {
			this.scheduler.beforeClear?.(this);
			// Await active workers before their component blocks can be reused.
			await Promise.all(
				this.systems
					.map(system => system.waitForRunToComplete())
					.filter(promise => promise instanceof Promise),
			);
			for(let entity of Array.from(this.entities.values())) {
				this.removeEntity(entity);
			}
			this.systems.forEach(system => system.clear());
			this.scheduler.reset?.(this);
			this.freeAllPendingBuffers();

			this.pristine = true;
		} finally {
			this.clearing = false;
		}
	}
	removeEntity(entity: E) {
		// Match the instance as well as the eid: a stale entity must not remove a newer entity that owns the same key.
		if(this.entities.get(entity.eid) !== entity) {
			return;
		}

		this.entities.delete(entity.eid);
		this.emit('entity-removed', entity);
		entity.deleteAllComponentMemory();
	}
	// Fires the death hooks then removes the entity
	onEntityDied(entity: E) {
		if(this.entities.get(entity.eid) !== entity) {
			return;
		}

		const registry = this.registry as RegisteredComponentRegistry<C>;
		const components = entity.components as Partial<C>;
		for(let name of Object.keys(components) as Array<keyof C>) {
			const definition = registry[name];
			const component = components[name];
			if(definition?.died && component) {
				// A bad hook must not abort the death; mirror the update-loop convention and surface a system-error.
				try {
					definition.died(component, entity, this as unknown as BaseWorld);
				} catch(e) {
					const error = e as Error;
					console.error(`Error in died hook for component ${String(name)} (entity ${entity.eid}): ${error.message}`, error);
					this.emit('system-error', { system: String(name), error, entityId: entity.eid, phase: 'died' });
				}
			}
		}

		this.emit('entity-died', entity);
		this.removeEntity(entity);
	}
	getEntityByEid(eid: number): E | undefined {
		return this.entities.get(eid);
	}

	// Queues a component block to be freed when all systems done using it, running the definition's free hook (if any)
	// at that same deferred point so a system still mid-run can't observe the resource being torn down early.
	deferComponentMemoryFree(memoryComponent: MemoryComponent, index: number, free?: () => void) {
		this.nextFreeBuffer.frees.push({ memoryComponent, index, free });
	}
	// A system finished a run; if the active buffer was waiting on it, drop it and, once nothing is left to wait
	// for, free the buffer. One completion is enough: the system is now done touching the block for that run, and
	// every later run applies the pending removed-delta before its update loop, so it can never process the freed
	// entity again.
	notifySystemRunCompleted(system: System<C>) {
		if(this.activeFreeBuffer.waitingSystems.delete(system) && this.activeFreeBuffer.waitingSystems.size === 0) {
			this.processFreeBuffers();
		}
		this.scheduler.runCompleted?.(this, system);
	}
	// A worker run abandoned by clear() finally replied, so it's done with the old world's blocks. Not while a newer
	// run is in flight: that one still reports completion itself.
	notifyAbandonedRunFinished(system: System<C>) {
		if(system.isCurrentlyRunning()) {
			return;
		}
		if(this.activeFreeBuffer.waitingSystems.delete(system) && this.activeFreeBuffer.waitingSystems.size === 0) {
			this.processFreeBuffers();
		}
	}
	private processFreeBuffers() {
		// Loop so a promoted buffer with no systems to wait for is freed the same tick rather than a frame later.
		while(this.activeFreeBuffer.waitingSystems.size === 0) {
			if(this.activeFreeBuffer.frees.length > 0) {
				this.performFrees(this.activeFreeBuffer);
			}
			if(this.nextFreeBuffer.frees.length === 0) {
				break;
			}
			this.promoteNextFreeBuffer();
		}
	}
	private promoteNextFreeBuffer() {
		// active is now empty (its frees were performed); swap roles and reuse it as the new next buffer.
		const emptied = this.activeFreeBuffer;
		this.activeFreeBuffer = this.nextFreeBuffer;
		this.nextFreeBuffer = emptied;

		const active = this.activeFreeBuffer;
		active.waitElapsed = 0;
		active.waitingSystems.clear();
		for(let system of this.systems) {
			// Only an in-flight run can be holding these blocks: a run that starts later only sees live entities, since
			// workers apply the removed-delta before touching memory.
			if(system.isCurrentlyRunning()) {
				active.waitingSystems.add(system);
			}
		}
	}
	// On reload every system was just cleared, so the old targets no longer apply. Collapse whatever was pending into
	// `active`, waiting only on runs the clear abandoned mid-flight (each releases itself when its stale reply lands).
	private consolidateFreeBuffersForReload(abandoned: ReadonlyArray<System<C>>) {
		const active = this.activeFreeBuffer;
		active.frees.push(...this.nextFreeBuffer.frees);
		this.nextFreeBuffer.frees.length = 0;
		active.waitingSystems.clear();
		abandoned.forEach(system => active.waitingSystems.add(system));
		active.waitElapsed = 0;
	}
	// Frees both buffers outright. Only safe once every system's in-flight run has finished (see clear()), since it
	// skips the per-system wait the update loop normally enforces.
	private freeAllPendingBuffers() {
		this.performFrees(this.activeFreeBuffer);
		this.performFrees(this.nextFreeBuffer);
		this.activeFreeBuffer.waitingSystems.clear();
		this.activeFreeBuffer.waitElapsed = 0;
		this.nextFreeBuffer.waitingSystems.clear();
		this.nextFreeBuffer.waitElapsed = 0;
	}
	private performFrees(buffer: ComponentFreeBuffer<C>) {
		for(let deferred of buffer.frees) {
			deferred.free?.();
			deferred.memoryComponent.delete(deferred.index);
		}
		buffer.frees.length = 0;
	}
	private checkFreeBufferTimeout(elapsedTime: number) {
		const active = this.activeFreeBuffer;
		if(active.waitingSystems.size === 0) {
			return;
		}

		active.waitElapsed += elapsedTime;
		if(active.waitElapsed >= FREE_BUFFER_STUCK_MS) {
			const stuck = Array.from(active.waitingSystems).map(system => system.name).join(', ');
			console.warn(`shared-memory-ecs: deferred component free waited over ${FREE_BUFFER_STUCK_MS}ms on system(s): ${stuck}; freeing anyway`);
			active.waitingSystems.clear();
			this.processFreeBuffers();
		}
	}

	addSystem<T extends System<C>>(system: T): T {
		this.systems.push(system);
		this.restagger();
		this.scheduler.systemAdded?.(this, system);
		this.emit('system-added', system);
		// load() already handed its entities to the other systems, so a late worker would never get the heap or them.
		if(!this.pristine && !this.isLoading) {
			void system.finishLoading();
		}
		return system;
	}
	// Only systems whose placement changed are realigned, so ones already mid-period keep their timing.
	private restagger() {
		if(this.staggerSlotMs === undefined) {
			return;
		}
		for(const [system, phase] of assignStaggeredPhases(this.systems, this.staggerSlotMs)) {
			if(system.phase !== phase) {
				system.phase = phase;
				system.alignToPhase();
			}
		}
	}
	addSystemIfNotExists(system: System<C>) {
		let index = this.systems.findIndex(otherSystem => system.name === otherSystem.name);
		if(index === -1) {
			this.addSystem(system);
		}
	}
	removeSystem(name: string) {
		let index = this.systems.findIndex(system => system.name === name);
		if(index !== -1) {
			const [system] = this.systems.splice(index, 1);
			this.restagger();
			this.scheduler.systemRemoved?.(this, system);
			this.emit('system-removed', system);
			if(this.activeFreeBuffer.waitingSystems.delete(system) && this.activeFreeBuffer.waitingSystems.size === 0) {
				this.processFreeBuffers();
			}
		}
	}

	update(elapsedTime: number): SchedulerUpdateResult {
		if(this.isLoading) {
			return {};
		}
		this.emit('update-started', elapsedTime);
		const result = this.runUpdate(elapsedTime);
		this.emit('update-finished', elapsedTime);

		return result;
	}
	private runUpdate(elapsedTime: number): SchedulerUpdateResult {
		this.playerTime += elapsedTime;
		if(this.paused) {
			return {};
		}
		const unscaledElapsedTime = elapsedTime;
		elapsedTime = this.timeScale * elapsedTime;

		this.gameTime += elapsedTime;

		// Promote before running: a run this same update then counts toward the wait, instead of after it.
		this.processFreeBuffers();

		// Keep an empty heap buffer fanned out ahead of any worker that allocates off-thread, so its allocations land in
		// a buffer every thread already holds. Done here (before dispatching runs) so the resulting grow-buffer message
		// is queued to each worker before its run message - postMessage is FIFO, so the worker has the buffer first.
		if(this.needsSpareBuffer) {
			this.heap.ensureSpareBuffer();
		}

		const result = this.scheduler.update(this, elapsedTime);

		this.checkFreeBufferTimeout(unscaledElapsedTime);

		return result;
	}
	pause() {
		this.paused = true;
	}
	get paused(): boolean {
		return this.isPaused;
	}
	set paused(paused: boolean) {
		if(this.isPaused === paused) {
			return;
		}
		this.isPaused = paused;
		if(paused) {
			this.scheduler.pause?.(this);
		}
	}
	prepareForSystemDispatch(): boolean {
		if(!this.dispatchAllowed) {
			return false;
		}
		if(this.needsSpareBuffer) {
			this.heap.ensureSpareBuffer();
		}
		return true;
	}
	get dispatchAllowed(): boolean {
		return !this.clearing && !this.destroyed;
	}
	resume() {
		this.paused = false;
	}

	addEntityToEntityWorkerSystem(entity: BaseEntity<C>, component: keyof C) {
		if(this.isBulkLoading) {
			return;
		}
		this.systems.forEach(system => {
			if(system instanceof EntitySystem && system.options.components?.includes(component)) {
				system.checkAddEntity(entity);
			} else if(system instanceof EntityWorkerSystem) {
				if(this.queriesReferenceComponent(system.options, component)) {
					system.checkAddEntity(entity);
				}
			}
		});
	}
	removeEntityFromEntityWorkerSystem(entity: BaseEntity<C>, component: keyof C) {
		if(this.isBulkLoading) {
			return;
		}
		this.systems.forEach(system => {
			if(system instanceof EntitySystem && system.options.components?.includes(component)) {
				system.removeEntity(entity);
			} else if(system instanceof EntityWorkerSystem) {
				if(this.queriesReferenceComponent(system.options, component)) {
					system.checkAddEntity(entity);
				}
			}
		});
	}
	// Takes only query keys: an EntityWorkerSystem<C> parameter would make BaseWorld (and BaseEntity) invariant in C.
	private queriesReferenceComponent(options: WorkerQueryKeys, component: keyof C): boolean {
		const affectsMainQuery = options.required.includes(component)
			|| !!options.not?.includes(component)
			|| !!options.optional?.includes(component);
		const affectsSubQuery = Object.values(options.queries ?? {}).some(query => {
			return query.required.includes(component)
				|| !!query.not?.includes(component)
				|| !!query.optional?.includes(component);
		});

		return affectsMainQuery || affectsSubQuery;
	}

	destroy() {
		if(this.destroyed) {
			return;
		}
		this.abortActiveLoad();

		this.systems.forEach(system => {
			system.destroy();
		});
		this.scheduler.destroy?.(this);
		this.destroyed = true;
	}
}

function loadProgress(phase: WorldLoadPhase, done: number, total: number): WorldLoadProgress {
	const { start, weight } = LOAD_PHASES[phase];
	return { phase, done, total, fraction: start + weight * (total === 0 ? 1 : done / total) };
}
function defaultLoadYield(): Promise<void> {
	const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
	return scheduler?.yield ? scheduler.yield() : new Promise(resolve => setTimeout(resolve, 0));
}
function rejectOnAbort(signal: AbortSignal): Promise<never> {
	return new Promise((_, reject) => {
		if(signal.aborted) {
			reject(signal.reason);
		} else {
			signal.addEventListener('abort', () => reject(signal.reason), { once: true });
		}
	});
}

// Removed components are deleted from the bag, so the key list alone identifies the component set.
function batchByComponents<C extends ComponentMap>(entities: Iterable<BaseEntity<C>>): EntityBatch<C> {
	const batch: EntityBatch<C> = { entities: [], groupIndexes: [], groups: [] };
	const groupIndexByKey = new Map<string, number>();
	for(let entity of entities) {
		const key = Object.keys(entity.components).sort().join(',');
		let groupIndex = groupIndexByKey.get(key);
		if(groupIndex === undefined) {
			groupIndex = batch.groups.push(entity) - 1;
			groupIndexByKey.set(key, groupIndex);
		}
		batch.entities.push(entity);
		batch.groupIndexes.push(groupIndex);
	}
	return batch;
}
