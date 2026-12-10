import type MemoryHeap from '@daneren2005/shared-memory-objects/memory-heap';
import type { GrowBufferData } from '@daneren2005/shared-memory-objects/memory-heap';
import type BaseWorld from '../world';
import type BaseEntity from '../entity';
import type { BaseComponent, ComponentDefinitionMap, ComponentMap } from '../component-definition';
import type { ComponentTypedArray } from '../memory-component';
import type SharedRandom from '../shared-random';
import System, { forEachInMatchingGroups, type EntityBatch, type SystemConfig, type SystemErrorPhase } from './system';
import type EntitySystemWorkerMessage from './workers/entity-system-worker-message';
import type { EntityWorkBatch, LoadQueryDelta } from './workers/entity-system-worker-message';
import EntitySystemWebWorker from './workers/entity-system-web-worker';
import { getPackedTransferables, packEntities } from './workers/packed-membership';
import type { SchedulerEffects } from '../scheduling/scheduler';

const MAIN_QUERY_NAME = '___main';

// Runs an update function over the raw shared-memory blocks of its matched entities. Uses getWorker() when
// Web Workers + SharedArrayBuffer exist, else falls back to EntitySystemWebWorker on the main thread. No game
// concepts; games inject per-run data via addDataToWorld.
export default abstract class EntityWorkerSystem<
	C extends ComponentMap,
	T extends EntityUpdateComponents<C>,
	W extends EntityWorkerSystemWorld = EntityWorkerSystemWorld,
	D = unknown,
> extends System<C> {
	entities: Map<number, BaseEntity<C>> = new Map();
	options: EntityWorkerSystemConfig<C, T, W, D>;

	worker: Worker | EntitySystemWebWorker<C, T, W, D>;
	isWorkerThread: boolean;

	private initialized = false;
	private initPromise: PromiseWithResolvers<void> | null = null;
	private initError: Error | null = null;
	private loadingPromise: PromiseWithResolvers<void> | null = null;
	private runCompletePromise: Resolvable | null = null;
	private isRunning = false;
	private workPass: { entities: Array<BaseEntity<C>>, cursor: number, elapsedTime: number, gameTime: number } | undefined;
	private timingBatch: Pick<EntityWorkBatch, 'first' | 'last'> | undefined;
	private pendingEffects: SchedulerEffects | undefined;
	private completeEffects: ((effects: SchedulerEffects) => void) | undefined;
	// Bumped by clear(); checked on each event to make certain we are dealing with the correct world
	private generation = 0;
	protected queryEntities: { [key: string]: Map<number, BaseEntity<C>> } = {};
	// Membership changes since the last run(), flushed each run as a delta so a steady-state run sends empty
	// arrays rather than re-transmitting every eid. The worker applies these to its own list (see applyQueryDelta).
	private queryDeltas: { [key: string]: MembershipDelta<C> } = {};
	// Set by a bulk join, which leaves its members out of queryDeltas: the next load message reads the membership maps.
	private bulkMembershipPending = false;

	addDataToWorld?(world: W): void;

	constructor(world: BaseWorld<ComponentDefinitionMap, C>, options: EntityWorkerSystemConfig<C, T, W, D>) {
		super(world, options);
		if(options.workBatchSize !== undefined && (!Number.isSafeInteger(options.workBatchSize) || options.workBatchSize <= 0)) {
			throw new Error('workBatchSize must be a positive safe integer');
		}
		this.options = options;
		Object.keys(this.options.queries ?? {}).forEach(queryName => {
			this.queryEntities[queryName] = new Map();
		});

		world.on('entity-added', (entity: BaseEntity<C>) => {
			if(!world.isBulkLoading) {
				this.checkAddEntity(entity);
			}
		});
		world.on('entity-removed', (entity: BaseEntity<C>) => {
			this.removeEntity(entity);
		});

		world.entities.forEach(entity => {
			this.checkAddEntity(entity);
		});

		if(!options.forceMainThread && typeof globalThis.Worker !== 'undefined' && typeof globalThis.SharedArrayBuffer !== 'undefined') {
			this.worker = options.getWorker();
			this.isWorkerThread = true;
			// Forward heap growth so the worker's reconstructed heap can resolve pointers into new buffers.
			world.on('grow-buffer', (buffer: GrowBufferData) => {
				this.worker.postMessage({ type: 'grow-buffer', buffer });
			});
		} else {
			this.worker = new EntitySystemWebWorker(options.updateFunction, world, !!options.createsEntities, !!options.addsComponents);
			this.isWorkerThread = false;
		}

		this.initWorker();
	}

	private initWorker() {
		// Emits the worker's own error, which carries the stack; init rejects with a wrapper naming the system.
		const onWorkerError = (initError: Error, error: Error, phase: SystemErrorPhase) => {
			this.onError(error, { phase });
			if(!this.initialized) {
				this.initError = initError;
				this.initPromise?.reject(initError);
			}
		};
		if(!(this.worker instanceof EntitySystemWebWorker)) {
			const onErrorEvent = (event: ErrorEvent | MessageEvent) => {
				onWorkerError(new Error(`Worker ${this.name} failed to load`, { cause: event }), errorFromEvent(this.name, event), 'workerError');
			};
			this.worker.onerror = onErrorEvent;
			this.worker.onmessageerror = onErrorEvent;
		}

		this.worker.onmessage = (e: MessageEvent) => {
			let message = e.data as EntitySystemWorkerMessage;
			if(message.type === 'unhandled-rejection') {
				onWorkerError(new Error(`Worker ${this.name} had an unhandled promise rejection`, { cause: message.error }), message.error, 'unhandledRejection');
			} else if(message.type === 'worker-error') {
				this.onError(message.error, { phase: 'workerMessage' });
				if(message.messageType === 'load') {
					this.loadingPromise?.reject(message.error);
					this.loadingPromise = null;
				}
			} else if(message.type === 'init-complete') {
				this.initialized = true;
				if(this.initPromise) {
					this.initPromise.resolve();
					this.initPromise = null;
				}
			} else if(message.type === 'loaded') {
				if(this.loadingPromise) {
					this.loadingPromise.resolve();
					this.loadingPromise = null;
				}
			} else if(message.type === 'grow-buffer-from-worker') {
				// A buffer this worker grew while allocating: adopt into the main heap and fan out to sibling workers.
				this.world.addGrownBuffer(message.buffer);
			} else if(message.type === 'run-complete') {
				// A reply from a run that started before a clear(): the world it ran over is gone, so drop it whole.
				if(message.generation !== this.generation) {
					if(this.world.scheduler.prepareEffects) {
						this.discardWorkerAllocations(message);
					}
					this.world.notifyAbandonedRunFinished(this);
					return;
				}
				const timingBatch = this.timingBatch && { ...this.timingBatch, last: this.timingBatch.last || !!message.workFailed };
				if(message.workFailed) {
					this.workPass = undefined;
				}

				if(!this.completeEffects) {
					this.applyWorkerEffects(message, true, timingBatch);
					return;
				}
				this.world.emit(`system-${this.name}-worker-finished`, message.runTime, timingBatch);
				const generation = this.generation;
				let settled = false;
				const finish = () => {
					this.pendingEffects = undefined;
					this.isRunning = false;
					this.runCompletePromise?.resolve();
					this.runCompletePromise = null;
				};
				const effects: SchedulerEffects = {
					apply: () => {
						if(settled) {
							return;
						}
						if(generation !== this.generation) {
							effects.discard();
							return;
						}
						settled = true;
						this.pendingEffects = undefined;
						try {
							this.applyWorkerEffects(message, false, timingBatch);
						} catch(error) {
							this.onError(error as Error, { phase: 'run' });
							this.world.notifySystemRunCompleted(this);
						} finally {
							finish();
						}
					},
					discard: () => {
						if(settled) {
							return;
						}
						settled = true;
						this.discardWorkerAllocations(message);
						finish();
					},
				};
				this.pendingEffects = effects;
				this.completeEffects(effects);
			}
		};

		const message: EntitySystemWorkerMessage<W, D> = {
			type: 'init',
		};

		this.worker.postMessage(message);
	}

	private applyWorkerEffects(message: WorkerRunCompletion, emitWorkerFinished: boolean, timingBatch: Pick<EntityWorkBatch, 'first' | 'last'> | undefined): void {
		this.isRunning = false;
		if(emitWorkerFinished) {
			this.world.emit(`system-${this.name}-worker-finished`, message.runTime, timingBatch);
		}

		// User-code errors caught inside the run: log + emit on the main thread, one per failure.
		message.errors.forEach(({ error, entityId, phase }) => {
			this.onError(error, { entityId, phase });
		});

		// Structural changes are applied only after the worker has finished iterating its snapshot. Attaching emits
		// the same entity events as a main-thread mutation, which rechecks every affected system/query and queues
		// refreshed component bundles for their next run.
		(message.componentChanges ?? []).forEach(change => {
			const entity = this.world.getEntityByEid(change.entityId);
			if(change.type === 'add') {
				const definition = this.world.registry[change.component.name as keyof C];
				if(!entity || !definition || change.component.name === 'entity') {
					definition?.memoryComponent.delete(change.component.index);
					return;
				}

				const componentName = change.component.name as keyof C;
				entity.removeComponent(componentName);
				entity.attachComponent(componentName, change.component.index, true);
			} else if(entity && change.componentName !== 'entity') {
				entity.removeComponent(change.componentName);
			}
		});

		// Before the per-entity events: an entity killed this run is still in the world here, since `death`
		// is dispatched below and removes it.
		for(const event of Object.keys(message.systemEvents)) {
			this.emit(event, message.systemEvents[event]);
		}

		message.events.forEach(event => {
			// Look up on the world, not the query cache, so events for sub-query-only entities still route.
			const entity = this.world.getEntityByEid(event.entityId);
			if(!entity) {
				console.warn(`${this.name}-event ${event.event}: Could not find entity with id ${event.entityId}`);
				return;
			}

			entity.emit(event.event, ...event.args);
		});

		// After deaths, so an entity created this run isn't immediately removed. Adopts the blocks the worker
		// already allocated + wrote, rather than re-creating them.
		message.created.forEach(descriptor => {
			this.world.adoptEntity(descriptor);
		});

		this.world.emit(`system-${this.name}-worker-events-finished`, message.runTime, timingBatch);
		this.world.notifySystemRunCompleted(this);

		if(this.runCompletePromise) {
			this.runCompletePromise.resolve();
			this.runCompletePromise = null;
		}
	}

	private discardWorkerAllocations(message: WorkerRunCompletion): void {
		for(const entity of message.created) {
			for(const [name, index] of Object.entries(entity.components)) {
				this.world.registry[name as keyof C]?.memoryComponent.delete(index);
			}
		}
		for(const change of message.componentChanges ?? []) {
			if(change.type === 'add') {
				this.world.registry[change.component.name as keyof C]?.memoryComponent.delete(change.component.index);
			}
		}
	}

	init(): Promise<void> | void {
		if(this.initError) {
			return Promise.reject(this.initError);
		}
		if(this.initialized) {
			return;
		} else if(this.initPromise) {
			return this.initPromise.promise;
		}

		this.initPromise = Promise.withResolvers<void>();
		return this.initPromise.promise;
	}

	// Sends the init data plus pending membership over, so the worker caches every loaded entity before reporting loaded
	finishLoading(): Promise<void> {
		// Assigned before posting: the main-thread fallback replies synchronously from inside postMessage.
		this.loadingPromise = Promise.withResolvers<void>();
		const { promise } = this.loadingPromise;

		const transfer: Array<Transferable> = [];
		const queries: { [key: string]: LoadQueryDelta<T> } = {};
		Object.entries(this.options.queries ?? {}).forEach(([queryKey, query]) => {
			queries[queryKey] = this.buildLoadDelta(queryKey, query, this.queryEntities[queryKey], transfer);
		});
		const entities = this.buildLoadDelta(MAIN_QUERY_NAME, this.options, this.entities, transfer);
		this.bulkMembershipPending = false;
		const message: EntitySystemWorkerMessage<W, D> = {
			type: 'load',
			data: this.options.getInitData?.(),
			gameTime: this.gameTime,
			entities,
			queries,
			// Only a real worker needs the buffers to rebuild a heap, plus the pools + eid counter to allocate off-thread.
			heap: this.isWorkerThread ? this.world.heap.getSharedMemory() : undefined,
			sharedMemory: this.isWorkerThread ? this.world.getSharedComponentMemory() : undefined,
			// Factory templates only go to workers that create entities.
			factoryConfigs: this.isWorkerThread && this.options.createsEntities ? this.world.factory.configs : undefined,
			factoryClasses: this.isWorkerThread && this.options.createsEntities ? this.world.factory.getWorkerClasses() : undefined,
			addsComponents: !!this.options.addsComponents,
		};
		if(this.worker instanceof EntitySystemWebWorker) {
			this.worker.postMessage(message);
		} else {
			this.worker.postMessage(message, transfer);
		}

		return promise;
	}

	// Un-initializes the system so its world can be reused
	clear() {
		super.clear();
		this.pendingEffects?.discard();

		if(this.isRunning) {
			if(!this.runCompletePromise) {
				const { promise, resolve } = Promise.withResolvers<void>();
				this.runCompletePromise = { promise, resolve };
			}
		}
		this.isRunning = false;
		this.generation++;

		this.entities.clear();
		Object.values(this.queryEntities).forEach(list => list.clear());
		this.queryDeltas = {};
		this.bulkMembershipPending = false;
		this.workPass = undefined;
		this.timingBatch = undefined;

		const message: EntitySystemWorkerMessage = { type: 'reset' };
		this.worker.postMessage(message);
	}

	update(elapsedTime: number): boolean {
		if(this.isRunning) {
			this.currentDelta += elapsedTime;

			return false;
		} else if(this.workPass) {
			this.currentDelta += elapsedTime;
			this.run(this.workPass.elapsedTime);
			return true;
		} else {
			return super.update(elapsedTime);
		}
	}
	// A run finishes off-thread, not when update() returns; completedRuns is bumped on the worker's run-complete.
	protected onRunFinished() {}
	isCurrentlyRunning(): boolean {
		return this.isRunning;
	}
	get readComponents(): ReadonlyArray<PropertyKey> {
		const queries = [this.options, ...Object.values(this.options.queries ?? {})];
		// Exclusions decide membership, so adding or removing one must be ordered like a read.
		return ['entity', ...this.reads ?? [], ...queries.flatMap(query => [...query.required, ...query.optional ?? [], ...query.not ?? []])];
	}
	get requiresExclusiveScheduling(): boolean {
		return super.requiresExclusiveScheduling || this.options.createsEntities === true || this.options.addsComponents === true;
	}
	get createdComponents(): ReadonlyArray<PropertyKey> {
		const components = this.options.createsEntities;
		return components && typeof components !== 'boolean' ? ['entity', ...components] : [];
	}
	get addedComponents(): ReadonlyArray<PropertyKey> {
		const components = this.options.addsComponents;
		return components && typeof components !== 'boolean' ? components : [];
	}
	get creationReadComponents(): ReadonlyArray<PropertyKey> {
		const queries = Object.values(this.options.queries ?? {});
		if(this.tracksMainQuery) {
			queries.push(this.options);
		}
		return [...this.reads ?? [], ...queries.flatMap(query => {
			const required = query.required.filter(component => component !== 'entity');
			const optional = query.optional?.filter(component => component !== 'entity') ?? [];
			// With another required component, reading dead flags does not make this an all-entity query.
			return [...required.length ? required : ['entity'], ...optional, ...query.not ?? []];
		})];
	}
	get creationReadQueries(): ReadonlyArray<ReadonlyArray<PropertyKey>> | undefined {
		if(this.checkAddEntity !== EntityWorkerSystem.prototype.checkAddEntity || this.matchesQuery !== EntityWorkerSystem.prototype.matchesQuery) {
			return undefined;
		}
		const queries = Object.values(this.options.queries ?? {});
		if(this.tracksMainQuery) {
			queries.push(this.options);
		}
		return queries.map(query => query.required);
	}
	waitForRunToComplete(): void | Promise<void> {
		if(!this.isRunning) {
			return;
		}
		if(!this.runCompletePromise) {
			const { promise, resolve } = Promise.withResolvers<void>();
			this.runCompletePromise = { promise, resolve };
		}
		return this.runCompletePromise.promise;
	}
	run(elapsedTime: number): void {
		let workBatch: Extract<EntitySystemWorkerMessage, { type: 'run' }>['workBatch'];
		let gameTime = this.gameTime;
		if(this.options.workBatchSize !== undefined && this.tracksMainQuery) {
			const first = !this.workPass;
			const pass = this.workPass ??= { entities: Array.from(this.entities.values()), cursor: 0, elapsedTime, gameTime };
			gameTime = pass.gameTime;
			elapsedTime = pass.elapsedTime;
			const end = Math.min(pass.cursor + this.options.workBatchSize, pass.entities.length);
			const entityIds: Array<number> = [];
			for(; pass.cursor < end; pass.cursor++) {
				const entity = pass.entities[pass.cursor];
				if(this.entities.get(entity.eid) === entity) {
					entityIds.push(entity.eid);
				}
			}
			const last = pass.cursor === pass.entities.length;
			workBatch = { entityIds, first, last };
			if(last) {
				this.workPass = undefined;
			}
		}
		const world = {
			gameTime,
			elapsedTime,
		} as W;
		if(!workBatch || workBatch.first) {
			this.addDataToWorld?.(world);
		}

		this.timingBatch = workBatch && { first: workBatch.first, last: workBatch.last };
		this.isRunning = true;
		this.completeEffects = this.world.scheduler.prepareEffects?.(this.world, this);
		let entities = this.buildQueryDelta(MAIN_QUERY_NAME, this.options);
		let queries: { [key: string]: QueryDelta<T> } = {};
		Object.entries(this.options.queries ?? {}).forEach(([queryKey, query]) => {
			queries[queryKey] = this.buildQueryDelta(queryKey, query);
		});
		let message: EntitySystemWorkerMessage<W> = {
			type: 'run',
			generation: this.generation,
			world,
			entities,
			queries,
			workBatch,
		};
		this.worker.postMessage(message);
	}

	private buildQueryDelta(queryName: string, query: EntityWorkerSystemQuery<C>, members?: EntityMembers<C>): QueryDelta<T> {
		const delta = this.getQueryDelta(queryName);
		const added: Array<UpdateEntityConfigObject<T>> = [];
		for(const entity of (members ?? delta.added).values()) {
			added.push({
				entityId: entity.eid,
				components: this.buildComponents(entity, query),
			});
		}
		const removed = Array.from(delta.removed);
		this.queryDeltas[queryName] = { added: new Set(), removed: new Set(), unsent: new Set() };

		return { added, removed };
	}
	private buildLoadDelta(queryName: string, query: EntityWorkerSystemQuery<C>, list: Map<number, BaseEntity<C>>, transfer: Array<Transferable>): LoadQueryDelta<T> {
		const members = this.bulkMembershipPending ? list : this.getQueryDelta(queryName).added;
		if(!this.isWorkerThread) {
			return this.buildQueryDelta(queryName, query, members);
		}

		const packedAdded = packEntities(members, [...query.required, ...query.optional ?? []]);
		transfer.push(...getPackedTransferables(packedAdded));
		return { ...this.buildQueryDelta(queryName, query, new Set()), packedAdded };
	}
	private buildComponents(entity: BaseEntity<C>, query: EntityWorkerSystemQuery<C>): T {
		const components = {} as T;
		[
			...query.required,
			...query.optional ?? [],
		].forEach(componentName => {
			// Reuse the view cached on the accessor at attach: getBlock allocates a fresh subarray every call and an
			// entity joins many systems, so re-looking it up here per system was a measurable spawn-time cost.
			const block = entity.components[componentName]?.block;
			if(block) {
				components[componentName] = block as T[typeof componentName];
			}
		});

		return components;
	}

	isEntityInSystem(entity: BaseEntity<C>) {
		return this.entities.has(entity.eid);
	}
	protected matchesQuery(entity: BaseEntity<C>, query: EntityWorkerSystemQuery<C>): boolean {
		if(entity.components.entity.dead) {
			return false;
		}
		if(!this.matchesComponents(entity, query)) {
			return false;
		}
		if(query.filter && !query.filter(entity)) {
			return false;
		}

		return true;
	}
	private matchesComponents(entity: BaseEntity<C>, query: EntityWorkerSystemQuery<C>): boolean {
		if(query.required.find(component => !entity.components[component])) {
			return false;
		}
		if(query.not?.find(component => !!entity.components[component])) {
			return false;
		}

		return true;
	}
	private getQueryDelta(queryName: string): MembershipDelta<C> {
		let delta = this.queryDeltas[queryName];
		if(!delta) {
			delta = this.queryDeltas[queryName] = { added: new Set(), removed: new Set(), unsent: new Set() };
		}

		return delta;
	}
	// A pending removal this same frame is cancelled, so the net effect is a re-send rather than remove+add churn.
	private markAdded(delta: MembershipDelta<C>, entity: BaseEntity<C>, member: boolean) {
		if(!delta.removed.delete(entity.eid) && !member) {
			delta.unsent.add(entity.eid);
		}
		delta.added.add(entity);
	}
	// Only an entity the worker has never seen cancels out; one re-sent after a component change must still be dropped.
	private markRemoved(delta: MembershipDelta<C>, entity: BaseEntity<C>) {
		delta.added.delete(entity);
		if(!delta.unsent.delete(entity.eid)) {
			delta.removed.add(entity.eid);
		}
	}
	protected updateEntityList(queryName: string, list: Map<number, BaseEntity<C>>, entity: BaseEntity<C>, shouldInclude: boolean) {
		const delta = this.getQueryDelta(queryName);
		if(shouldInclude) {
			const member = list.get(entity.eid) === entity;
			list.set(entity.eid, entity);
			this.markAdded(delta, entity, member);
		} else if(list.delete(entity.eid)) {
			this.markRemoved(delta, entity);
		}
	}

	// WorkerSystem has no main query: its empty `required` would otherwise match every entity.
	protected get tracksMainQuery(): boolean {
		return true;
	}

	checkAddEntity(entity: BaseEntity<C>): boolean {
		const shouldAddToMain = this.tracksMainQuery && this.matchesQuery(entity, this.options);
		this.updateEntityList(MAIN_QUERY_NAME, this.entities, entity, shouldAddToMain);

		Object.entries(this.options.queries ?? {}).forEach(([queryName, query]) => {
			const queryList = this.queryEntities[queryName] ?? (this.queryEntities[queryName] = new Map());
			this.updateEntityList(queryName, queryList, entity, this.matchesQuery(entity, query));
		});

		return shouldAddToMain;
	}
	addEntities(batch: EntityBatch<C>): void {
		// A subclass with its own membership rule gets it applied per entity, exactly as entity-added would.
		if(this.checkAddEntity !== EntityWorkerSystem.prototype.checkAddEntity || this.matchesQuery !== EntityWorkerSystem.prototype.matchesQuery) {
			batch.entities.forEach(entity => this.checkAddEntity(entity));
			return;
		}

		this.bulkMembershipPending = true;
		if(this.tracksMainQuery) {
			this.addBatchToQuery(this.entities, this.options, batch);
		}
		Object.entries(this.options.queries ?? {}).forEach(([queryName, query]) => {
			const queryList = this.queryEntities[queryName] ?? (this.queryEntities[queryName] = new Map());
			this.addBatchToQuery(queryList, query, batch);
		});
	}
	private addBatchToQuery(list: Map<number, BaseEntity<C>>, query: EntityWorkerSystemQuery<C>, batch: EntityBatch<C>) {
		forEachInMatchingGroups(batch, entity => this.matchesComponents(entity, query), entity => {
			if(entity.components.entity.dead || (query.filter && !query.filter(entity))) {
				return;
			}
			list.set(entity.eid, entity);
		});
	}

	removeEntity(entity: BaseEntity<C>) {
		this.updateEntityList(MAIN_QUERY_NAME, this.entities, entity, false);
		Object.entries(this.queryEntities).forEach(([queryName, list]) => {
			this.updateEntityList(queryName, list, entity, false);
		});
	}

	// Re-evaluates every entity's membership against the current queries. Needed when a `filter` closes over mutable
	// state (e.g. a scope keyed on which group is active) and that state changes with no entity event to react to
	recheckMembership() {
		this.world.entities.forEach(entity => {
			this.checkAddEntity(entity);
		});
	}

	shouldRun(): boolean {
		return this.workPass !== undefined || this.entities.size > 0;
	}

	destroy() {
		super.destroy();
		this.pendingEffects?.discard();

		if('terminate' in this.worker) {
			this.worker.terminate();
		}
	}
}

interface Resolvable {
	promise: Promise<void>
	resolve: (value: void | PromiseLike<void>) => void
}

// The main thread's ErrorEvent rarely carries the worker's Error, so rebuild one whose stack points at the failing line.
function errorFromEvent(systemName: string, event: ErrorEvent | MessageEvent): Error {
	if(event instanceof MessageEvent) {
		return new Error(`Worker ${systemName} could not deserialize a message`);
	}
	if(event.error instanceof Error) {
		return event.error;
	}
	// A worker script that fails to fetch fires a plain Event with none of ErrorEvent's fields.
	const error = new Error(event.message || `Worker ${systemName} failed to load`);
	if(event.filename) {
		error.stack = `${error.name}: ${error.message}\n    at ${event.filename}:${event.lineno}:${event.colno}`;
	}
	return error;
}

export type EntityUpdateComponents<C extends ComponentMap = ComponentMap> = { [K in keyof C]?: ComponentTypedArray };
export type EntityQueryComponents<C extends ComponentMap = ComponentMap> = { [key: string]: Array<{ entityId: number, components: EntityUpdateComponents<C> }> };
type EntityUpdateFunctionImpl<C extends ComponentMap, T extends EntityUpdateComponents<C>, W extends EntityWorkerSystemWorld = EntityWorkerSystemWorld> = (
	world: W,
	entityId: number,
	components: T,
	queries: EntityQueryComponents<C>,
	callbacks: EntityWorkerSystemCallbacks<C>,
) => void;
export type EntityUpdateFunction<
	C extends ComponentMap,
	T extends EntityUpdateComponents<C>,
	W extends EntityWorkerSystemWorld = EntityWorkerSystemWorld,
	D = unknown,
> = EntityUpdateFunctionImpl<C, T, W> & {
	queryChanged?: EntityQueryChangedFunction<C, W>
	preRun?: EntityUpdatePreRunFunction<C, T, W>
	preBatch?: EntityUpdatePreRunFunction<C, T, W>
	entityRemoved?: EntityRemovedFunction<C, W>
	init?: EntityUpdateInitFunction<W, D, C, T>
	// Set on an update that uses world.heap or world.allocate, so starting it with createReadOnlyEntitySystemWorker
	// fails at startup instead of quietly running without them.
	requiresHeap?: boolean
};
// Runs after the load's membership is applied, so `entities`/`queries` already hold every loaded entity.
export type EntityUpdateInitFunction<
	W extends EntityWorkerSystemWorld = EntityWorkerSystemWorld,
	D = unknown,
	C extends ComponentMap = ComponentMap,
	T extends EntityUpdateComponents<C> = EntityUpdateComponents<C>,
> = (
	world: EntityWorkerSystemInitWorld,
	data: D | undefined,
	entities: Array<UpdateEntityConfigObject<T>>,
	queries: EntityQueryComponents<C>,
) => Partial<W> | void;
export type EntityUpdatePreRunFunction<C extends ComponentMap, T extends EntityUpdateComponents<C>, W extends EntityWorkerSystemWorld = EntityWorkerSystemWorld> = (
	world: W,
	entities: Array<UpdateEntityConfigObject<T>>,
	queries: EntityQueryComponents<C>,
	callbacks: EntityWorkerSystemCallbacks<C>,
) => void;
// Called once per sub-query whose membership changed this run, before preRun. `added` can repeat an entity already
// in the query (its component bundle was refreshed), so treat it as an upsert.
export type EntityQueryChangedFunction<C extends ComponentMap = ComponentMap, W extends EntityWorkerSystemWorld = EntityWorkerSystemWorld> = (
	world: W,
	queryName: string,
	delta: QueryDelta<EntityUpdateComponents<C>>,
	callbacks: EntityWorkerSystemCallbacks<C>,
) => void;
export type EntityRemovedFunction<C extends ComponentMap = ComponentMap, W extends EntityWorkerSystemWorld = EntityWorkerSystemWorld> = (
	world: W,
	entityId: number,
	callbacks: EntityWorkerSystemCallbacks<C>,
) => void;
export type UpdateEntityConfig<T extends EntityUpdateComponents = EntityUpdateComponents> = number | UpdateEntityConfigObject<T>;
export type UpdateEntityConfigObject<T extends EntityUpdateComponents> = {
	entityId: number
	components: T
};

export interface QueryDelta<T extends EntityUpdateComponents = EntityUpdateComponents> {
	added: Array<UpdateEntityConfigObject<T>>
	removed: Array<number>
}
// Sets so queuing can check for an already-queued or opposite change without scanning a growing array.
interface MembershipDelta<C extends ComponentMap> {
	added: Set<BaseEntity<C>>
	removed: Set<number>
	// Eids added since the last flush that the worker has no entry for.
	unsent: Set<number>
}
type EntityMembers<C extends ComponentMap> = Map<number, BaseEntity<C>> | Set<BaseEntity<C>>;

// Low-level off-thread allocation primitives, injected onto the worker `world` each run. `allocateEid` mints a
// heap-unique id; `allocateComponentBlock` pushes a block into a component's shared pool and returns its index.
// These are the foundation a future worker-side createEntity builds on (allocate + write blocks, then report the
// eid/indexes back for the main thread to adopt).
export interface WorkerAllocator {
	allocateEid(): number
	allocateComponentBlock(name: string, values: Array<number>): number
}

// No callbacks or elapsedTime: init only seeds worker-local state, outside any run.
export type EntityWorkerSystemInitWorld = Pick<EntityWorkerSystemWorld, 'gameTime' | 'getString' | 'heap' | 'random'>;

export interface EntityWorkerSystemWorld {
	gameTime: number
	elapsedTime: number
	getString(pointer: number): string
	// The reconstructed heap (real worker) or the shared main-thread heap (fallback), injected each run so an
	// update function can rebuild heap-backed structures (a SharedMap/SharedList) from a pointer in a component
	// block. Undefined before the first run and in workers started with createReadOnlyEntitySystemWorker.
	heap?: MemoryHeap
	// The world's shared seeded RNG; use instead of Math.random so saves can restore it.
	random: SharedRandom
	// Absent in workers started with createReadOnlyEntitySystemWorker.
	allocate?: WorkerAllocator
	// Injected each run on a system registered with createsEntities: builds a WorkerCreatedEntity descriptor from a
	// factory config (merges the type's template, allocates + writes each component's block). Drives createEntityWorker.
	buildEntityDescriptor?(config: WorkerCreateEntityConfig): WorkerCreatedEntity
	// Injected for systems with addsComponents. Allocates/writes a block off-thread; the main thread attaches it
	// after run completion so no running update observes a changing component set.
	buildComponentDescriptor?(name: string, config: Record<string, unknown>): WorkerCreatedComponent
}
// What a game passes to createEntityWorker: a factory-style config - the entity `type` plus any overrides layered
// over that type's factory template. The worker merges template + overrides, then allocates + writes each triggered
// component's block off-thread via the component's toBlock(config). The "entity" component is built on the main
// thread when the descriptor is adopted, since interning the type is main-thread-only.
export type WorkerCreateEntityConfig = { type: string, class?: never } & { [key: string]: unknown };
// The result reported back on run-complete: the minted id plus, per game component, the pool index the worker
// allocated. world.adoptEntity turns this into a real BaseEntity.
export interface WorkerCreatedEntity {
	eid: number
	type: string
	class?: string
	isStatic?: boolean
	components: { [name: string]: number }
}

export interface WorkerCreatedComponent {
	name: string
	index: number
}

export type WorkerComponentChange =
	| { type: 'add', entityId: number, component: WorkerCreatedComponent }
	| { type: 'remove', entityId: number, componentName: string };

export interface EntityWorkerSystemCallbacks<C extends ComponentMap = ComponentMap> {
	entityComponentChanged<K extends keyof C, P extends keyof C[K]>(entityId: number, componentName: K, prop: P, value: C[K][P]): void
	// Args are structured-cloned, so plain values only.
	emitEntityEvent(entityId: number, event: string, ...args: Array<unknown>): void
	// Emitted **on the system** with all its ids in one array. The allocation-free path for something that
	// happens to most entities every run; carries no args (values are already in shared memory).
	emitSystemEvent(event: string, entityId: number): void
	entityDied(entityId: number): void
	createEntity(entity: WorkerCreatedEntity): void
	addComponent(entityId: number, component: WorkerCreatedComponent): void
	removeComponent<K extends keyof C>(entityId: number, componentName: K): void
}

export interface EntityWorkerSystemQuery<C extends ComponentMap = ComponentMap> {
	required: Array<keyof C>
	optional?: Array<keyof C>
	not?: Array<keyof C>
	filter?: (entity: BaseEntity<C>) => boolean
}

export interface EntityWorkerSystemConfig<
	C extends ComponentMap,
	T extends EntityUpdateComponents<C>,
	W extends EntityWorkerSystemWorld = EntityWorkerSystemWorld,
	D = unknown,
> extends SystemConfig<C>, EntityWorkerSystemQuery<C> {
	// Each batch publishes independently; preRun and the logical delta/clock belong to the whole pass.
	workBatchSize?: number
	updateFunction: EntityUpdateFunction<C, T, W, D>
	getWorker: () => Worker
	forceMainThread?: boolean
	getInitData?: () => D
	// Opt in to worker-side entity creation (createEntityWorker). When set, factory templates and serializable class
	// allowlists are shipped to this system's worker; the worker entry must also pass the component registry to
	// createEntitySystemWorker so it has each component's toBlock(). Only systems that create entities need either.
	// A component list declares publication access for ConflictScheduler; true stays exclusive there.
	createsEntities?: boolean | ReadonlyArray<keyof C>
	// Opt in to worker-side component allocation through addComponentWorker. The worker entry must also pass the
	// component registry to createEntitySystemWorker so the worker has each component's toBlock().
	// A component list is scheduled as writes to those components by ConflictScheduler; true stays exclusive there.
	addsComponents?: boolean | ReadonlyArray<keyof C>

	queries?: { [key: string]: EntityWorkerSystemQuery<C> }
}

export type { BaseComponent };

type WorkerRunCompletion = Extract<EntitySystemWorkerMessage, { type: 'run-complete' }>;
