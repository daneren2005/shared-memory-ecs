import type EntitySystemWorkerMessage from './entity-system-worker-message';
import type { EntityEvent, SystemEvents, WorkerRunError } from './entity-system-worker-message';
import type { ComponentMap, WorkerComponentDefinitionMap } from '../../component-definition';
import type {
	EntityWorkerSystemCallbacks, EntityWorkerSystemWorld, EntityQueryComponents, EntityUpdateComponents,
	EntityUpdateFunction, QueryDelta, WorkerComponentChange, WorkerCreatedEntity,
} from '../entity-worker-system';
import QueryMembership from './query-membership';
import EntityWorkBatchState from './entity-work-batch';
import { expandPackedAdded } from './packed-membership';
import HeapWorkerMemory from './heap-worker-memory';
import ViewWorkerMemory from './view-worker-memory';
import type { WorkerMemory } from './worker-memory';

// The slice of the worker global scope createEntitySystemWorker touches. Passing `self` explicitly (rather than
// using the global) lets runners like @vitest/web-worker, which inject `self` as a module local, drive it.
export interface EntitySystemWorkerScope {
	onmessage: ((e: MessageEvent) => void) | null
	postMessage(message: EntitySystemWorkerMessage): void
	addEventListener?(type: 'unhandledrejection', listener: (event: PromiseRejectionEvent) => void): void
}

// Worker entry helper. Pass the component definitions only for a worker that creates entities or adds components.
export default function createEntitySystemWorker<
	C extends ComponentMap,
	T extends EntityUpdateComponents<C>,
	W extends EntityWorkerSystemWorld = EntityWorkerSystemWorld,
	D = unknown,
>(scope: EntitySystemWorkerScope, updateFunction: EntityUpdateFunction<C, T, W, D>, definitions?: WorkerComponentDefinitionMap) {
	runEntitySystemWorker(scope, updateFunction, new HeapWorkerMemory(scope, definitions));
}

// For a worker that only reads shared memory: no world.heap or world.allocate, and none of the allocator in its bundle.
export function createReadOnlyEntitySystemWorker<
	C extends ComponentMap,
	T extends EntityUpdateComponents<C>,
	W extends EntityWorkerSystemWorld = EntityWorkerSystemWorld,
	D = unknown,
>(scope: EntitySystemWorkerScope, updateFunction: EntityUpdateFunction<C, T, W, D>) {
	if(updateFunction.requiresHeap) {
		throw new Error('This update function requires the heap: start its worker with createEntitySystemWorker');
	}
	runEntitySystemWorker(scope, updateFunction, new ViewWorkerMemory());
}

export function runEntitySystemWorker<
	C extends ComponentMap,
	T extends EntityUpdateComponents<C>,
	W extends EntityWorkerSystemWorld = EntityWorkerSystemWorld,
	D = unknown,
>(scope: EntitySystemWorkerScope, updateFunction: EntityUpdateFunction<C, T, W, D>, memory: WorkerMemory) {
	scope.addEventListener?.('unhandledrejection', event => {
		postMessageTyped(scope, { type: 'unhandled-rejection', error: toCloneableError(event.reason) });
	});

	// Persistent lists, carried across runs and mutated by each run's delta.
	const entities = new QueryMembership<T>();
	const workState = new EntityWorkBatchState<T, W>();
	const queryEntities: { [key: string]: QueryMembership<T> } = {};
	const applyQueryDeltas = (deltas: { [key: string]: QueryDelta }): EntityQueryComponents<C> => {
		const queries: EntityQueryComponents<C> = {};
		for(const [queryKey, delta] of Object.entries(deltas)) {
			const membership = queryEntities[queryKey] ??= new QueryMembership<T>();
			membership.apply(delta as QueryDelta<T>);
			queries[queryKey] = membership.entries;
		}
		return queries;
	};
	// What updateFunction.init returned: persistent state (e.g. a seeded RNG) merged onto `world` each run.
	let worldExtension: Partial<W> | undefined;
	const getString = (pointer: number): string => memory.getString(pointer) ?? '';

	const handleMessage = (message: EntitySystemWorkerMessage<W, D>) => {
		if(message.type === 'init') {
			postMessageTyped(scope, {
				type: 'init-complete',
			});
		} else if(message.type === 'load') {
			memory.load(message);
			expandPackedAdded(message.entities, memory.pools);
			Object.values(message.queries).forEach(delta => expandPackedAdded(delta, memory.pools));
			entities.apply(message.entities as QueryDelta<T>);
			const queries = applyQueryDeltas(message.queries);
			worldExtension = updateFunction.init?.({ gameTime: message.gameTime, getString, heap: memory.heap, random: memory.random }, message.data, entities.entries, queries) ?? undefined;
			postMessageTyped(scope, {
				type: 'loaded',
			});
		} else if(message.type === 'grow-buffer') {
			memory.addSharedBuffer(message.buffer);
		} else if(message.type === 'reset') {
			workState.clear();
			// Drop the persistent lists so a reused world starts empty; worldExtension is refreshed by the next load.
			entities.clear();
			for(const key of Object.keys(queryEntities)) {
				delete queryEntities[key];
			}
			worldExtension = undefined;
		} else if(message.type === 'run') {
			message.world = workState.getWorld(message.world, message.workBatch);
			if(worldExtension) {
				Object.assign(message.world, worldExtension);
			}
			message.world.getString = getString;
			message.world.heap = memory.heap;
			message.world.random = memory.random;
			memory.prepareRun?.(message.world);
			const start = performance.now();
			let entityEvents: Array<EntityEvent> = [];
			let systemEvents: SystemEvents = {};
			let createdEntities: Array<WorkerCreatedEntity> = [];
			let componentChanges: Array<WorkerComponentChange> = [];
			let errors: Array<WorkerRunError> = [];

			entities.apply(message.entities as QueryDelta<T>);
			const runEntities = workState.getEntities(entities.entries, message.entities as QueryDelta<T>, message.workBatch);
			const queries = applyQueryDeltas(message.queries);

			let callbacks: EntityWorkerSystemCallbacks<C> = {
				entityComponentChanged<K extends keyof C, P extends keyof C[K]>(entityId: number, componentName: K, prop: P, value: C[K][P]) {
					entityEvents.push({
						entityId,
						event: 'component-property-updated',
						args: [componentName, prop, value],
					});
				},
				emitEntityEvent(entityId: number, event: string, ...args: Array<unknown>) {
					entityEvents.push({
						entityId,
						event,
						args,
					});
				},
				emitSystemEvent(event: string, entityId: number) {
					(systemEvents[event] ?? (systemEvents[event] = [])).push(entityId);
				},
				entityDied(entityId: number) {
					entityEvents.push({
						entityId,
						event: 'death',
						args: [],
					});
				},
				createEntity(entity: WorkerCreatedEntity) {
					createdEntities.push(entity);
				},
				addComponent(entityId, component) {
					componentChanges.push({ type: 'add', entityId, component });
				},
				removeComponent(entityId, componentName) {
					componentChanges.push({ type: 'remove', entityId, componentName: String(componentName) });
				},
			};
			if(updateFunction.queryChanged) {
				for(const [queryName, delta] of Object.entries(message.queries)) {
					if(!delta.added.length && !delta.removed.length) {
						continue;
					}
					try {
						updateFunction.queryChanged(message.world, queryName, delta, callbacks);
					} catch(err) {
						errors.push({ error: err as Error, phase: 'queryChanged' });
					}
				}
			}
			let preRunFailed = false;
			if(updateFunction.preRun && (!message.workBatch || message.workBatch.first)) {
				try {
					updateFunction.preRun(message.world, entities.entries, queries, callbacks);
				} catch(err) {
					preRunFailed = true;
					errors.push({ error: err as Error, phase: 'preRun' });
				}
			}

			// preRun sets up the run's state; if it threw, skip the entity loop rather than run over half-prepared data.
			if(!preRunFailed && updateFunction.preBatch) {
				try {
					updateFunction.preBatch(message.world, runEntities, queries, callbacks);
				} catch(err) {
					preRunFailed = true;
					errors.push({ error: err as Error, phase: 'preBatch' });
				}
			}
			if(!preRunFailed) {
				runEntities.forEach(entity => {
					try {
						updateFunction(message.world, entity.entityId, entity.components, queries, callbacks);
					} catch(err) {
						// One entity failing must not stop the rest of the run.
						errors.push({ error: err as Error, phase: 'update', entityId: entity.entityId });
					}
				});
			}

			if(updateFunction.entityRemoved) {
				message.entities.removed.forEach(entityId => {
					try {
						updateFunction.entityRemoved!(message.world, entityId, callbacks);
					} catch(err) {
						errors.push({ error: err as Error, phase: 'entityRemoved', entityId });
					}
				});
			}
			const runTime = performance.now() - start;
			workState.finish(message.workBatch, preRunFailed);

			postMessageTyped(scope, {
				type: 'run-complete',
				generation: message.generation,
				runTime,
				events: entityEvents,
				systemEvents,
				created: createdEntities,
				componentChanges,
				errors,
				workFailed: preRunFailed,
			});
		}
	};

	// Uncaught, a throw here reaches the main thread as a stackless ErrorEvent and leaves it waiting on a reply forever.
	scope.onmessage = function(e) {
		const message = e.data as EntitySystemWorkerMessage<W, D>;
		try {
			handleMessage(message);
		} catch(err) {
			const error = toCloneableError(err);
			if(message.type === 'run') {
				workState.finish(message.workBatch, true);
				postMessageTyped(scope, {
					type: 'run-complete',
					generation: message.generation,
					runTime: 0,
					events: [],
					systemEvents: {},
					created: [],
					componentChanges: [],
					errors: [{ error, phase: 'run' }],
					workFailed: true,
				});
			} else {
				postMessageTyped(scope, { type: 'worker-error', error, messageType: message.type });
			}
		}
	};
}

function postMessageTyped(scope: EntitySystemWorkerScope, message: EntitySystemWorkerMessage) {
	scope.postMessage(message);
}

// Keeps name, message and stack but drops anything structuredClone can't copy, such as a function in `cause`.
function toCloneableError(reason: unknown): Error {
	const error = new Error(reason instanceof Error ? reason.message : String(reason));
	if(reason instanceof Error) {
		error.name = reason.name;
		error.stack = reason.stack;
	}
	return error;
}
