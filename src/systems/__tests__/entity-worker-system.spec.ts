import { EntityWorkerSystem, TYPE_INDEX } from '../../index';
import createEntitySystemWorker, { type EntitySystemWorkerScope } from '../workers/create-entity-system-worker';
import type EntitySystemWorkerMessage from '../workers/entity-system-worker-message';
import type { BaseEntity, EntityWorkerSystemQuery, System } from '../../index';
import { createTestWorld, type ComponentArrays, type Components, type TestWorld } from '../../__tests__/fixtures/components';
import { eidsOf, listOf } from '../../__tests__/fixtures/entity-collections';
import { damageUpdate, DAMAGED_ENTITIES_EVENT, type DamageWorld, type DamageInitData } from '../../__tests__/fixtures/damage-update';
import { killUpdate, KILLED_ENTITIES_EVENT } from '../../__tests__/fixtures/kill-update';
import { spawnUpdate } from '../../__tests__/fixtures/spawn-update';
import { queryTargetUpdate } from '../../__tests__/fixtures/query-target-update';
import { typeReadUpdate, TYPE_READ_EVENT } from '../../__tests__/fixtures/type-read-update';
import { errorUpdate, POISON_MAX_HEALTH, type ErrorWorld } from '../../__tests__/fixtures/error-update';
import { componentChangeUpdate, type ComponentChangeWorld } from '../../__tests__/fixtures/component-change-update';
import { queryChangedUpdate, INITIAL_ENTITIES_EVENT, QUERY_ADDED_EVENT, QUERY_REMOVED_EVENT, TRACKED_EVENT, type QueryChangedWorld } from '../../__tests__/fixtures/query-changed-update';
import { randomUpdate, RANDOM_DRAWN_EVENT } from '../../__tests__/fixtures/random-update';
import SharedRandom, { RANDOM_STATE_LENGTH } from '../../shared-random';
import type { SystemError } from '../../index';

// Worker entry points loaded by @vitest/web-worker for the 'worker' mode below.
const NOOP_WORKER_URL = new URL('../../__tests__/fixtures/noop.worker.ts', import.meta.url);
const DAMAGE_WORKER_URL = new URL('../../__tests__/fixtures/damage.worker.ts', import.meta.url);
const KILL_WORKER_URL = new URL('../../__tests__/fixtures/kill.worker.ts', import.meta.url);
const SPAWN_WORKER_URL = new URL('../../__tests__/fixtures/spawn.worker.ts', import.meta.url);
const QUERY_TARGET_WORKER_URL = new URL('../../__tests__/fixtures/query-target.worker.ts', import.meta.url);
const TYPE_READ_WORKER_URL = new URL('../../__tests__/fixtures/type-read.worker.ts', import.meta.url);
const RANDOM_WORKER_URL = new URL('../../__tests__/fixtures/random.worker.ts', import.meta.url);
const ERROR_WORKER_URL =new URL('../../__tests__/fixtures/error.worker.ts', import.meta.url);
const COMPONENT_CHANGE_WORKER_URL = new URL('../../__tests__/fixtures/component-change.worker.ts', import.meta.url);
const QUERY_CHANGED_WORKER_URL = new URL('../../__tests__/fixtures/query-changed.worker.ts', import.meta.url);

// Every test runs against both backends: 'main-thread' (EntitySystemWebWorker) and 'worker' (a real worker
// module). Both must produce identical observable behavior.
type Mode = 'main-thread' | 'worker';
const MODES: Array<Mode> = ['main-thread', 'worker'];

interface StubOptions {
	getWorker?: () => Worker
	required: Array<keyof Components>
	not?: Array<keyof Components>
	queries?: { [key: string]: EntityWorkerSystemQuery<Components> }
}

// Waits a macrotask for a worker-mode run-complete message; a noop wait in main-thread mode.
function flush(): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, 0));
}

// Collects each batch of ids a system event carries.
function record(system: System<Components>, event: string): Array<Array<number>> {
	const batches: Array<Array<number>> = [];
	system.on(event, (entityIds: Array<number>) => batches.push(entityIds));
	return batches;
}

// Mirrors world.init(): boot the worker, then hand it its init data (finishLoading runs updateFunction.init).
async function initSystem(system: System<Components>): Promise<void> {
	await system.init();
	await system.finishLoading();
}

describe.each(MODES)('entity-worker-system (%s)', (mode) => {
	let world: TestWorld;
	let systems: Array<System<Components>>;
	beforeEach(() => {
		world = createTestWorld();
		systems = [];
	});
	afterEach(() => {
		systems.forEach(system => system.destroy());
	});

	// Bounded on the non-generic `System` base so it accepts systems that narrow `T` (invariant on
	// EntityWorkerSystem), which aren't assignable to the wide default.
	function useSystem<S extends System<Components>>(system: S): S {
		systems.push(system);
		world.addSystem(system);
		return system;
	}
	function createEntity(config: any): BaseEntity<Components> {
		return world.loadEntity(config);
	}

	it('with single component', () => {
		let system = useSystem(new StubSystem(world, mode, { required: ['health'] }));

		let entity1 = createEntity({ maxHealth: 100, speed: 100 });
		let entity2 = createEntity({ maxHealth: 100 });
		createEntity({ speed: 100 });
		expect(eidsOf(system.entities)).toEqual([entity1.eid, entity2.eid]);
	});

	it('with multiple component', () => {
		let system = useSystem(new StubSystem(world, mode, { required: ['health', 'movement'] }));

		let entity1 = createEntity({ maxHealth: 100, speed: 100 });
		createEntity({ maxHealth: 100 });
		createEntity({ speed: 100 });
		expect(eidsOf(system.entities)).toEqual([entity1.eid]);
	});

	it('with not components', () => {
		let system = useSystem(new StubSystem(world, mode, { required: ['health'], not: ['movement'] }));

		createEntity({ maxHealth: 100, speed: 100 });
		let entity2 = createEntity({ maxHealth: 100 });
		createEntity({ speed: 100 });
		expect(eidsOf(system.entities)).toEqual([entity2.eid]);
	});

	it('with dynamically added components in required list', () => {
		let system = useSystem(new StubSystem(world, mode, { required: ['health', 'movement'] }));

		let entity1 = createEntity({ maxHealth: 100, speed: 100 });
		createEntity({ maxHealth: 100 });
		let otherEntity = createEntity({ maxHealth: 100 });
		expect(eidsOf(system.entities)).toEqual([entity1.eid]);

		// Do add from correct component being added
		otherEntity.loadComponent('movement', { speed: 100 });
		expect(eidsOf(system.entities)).toEqual([entity1.eid, otherEntity.eid]);

		// Do remove from correct component being removed
		otherEntity.removeComponent('movement');
		expect(eidsOf(system.entities)).toEqual([entity1.eid]);
	});
	it('with dynamically added components in not list', () => {
		let system = useSystem(new StubSystem(world, mode, { required: ['health'], not: ['movement'] }));

		createEntity({ maxHealth: 100, speed: 100 });
		let entity2 = createEntity({ maxHealth: 100 });
		let otherEntity = createEntity({ maxHealth: 100, speed: 100 });
		expect(eidsOf(system.entities)).toEqual([entity2.eid]);

		otherEntity.removeComponent('movement');
		expect(eidsOf(system.entities)).toEqual([entity2.eid, otherEntity.eid]);

		otherEntity.loadComponent('movement', { speed: 100 });
		expect(eidsOf(system.entities)).toEqual([entity2.eid]);
	});

	it('query entity list only contains matching entities', () => {
		let system = useSystem(new StubSystem(world, mode, {
			required: ['health'],
			queries: {
				onlyMovement: {
					required: ['movement'],
				},
			},
		}));

		let movingEntity = createEntity({ maxHealth: 100, speed: 100 });
		createEntity({ maxHealth: 100 });

		expect(system.getQueryEntityEids('onlyMovement')).toEqual([movingEntity.eid]);
	});

	it('query entity list updates when required query component is added/removed', () => {
		let system = useSystem(new StubSystem(world, mode, {
			required: ['health'],
			queries: {
				onlyMovement: {
					required: ['movement'],
				},
			},
		}));

		let movingEntity = createEntity({ maxHealth: 100, speed: 100 });
		let staticEntity = createEntity({ maxHealth: 100 });

		expect(system.getQueryEntityEids('onlyMovement')).toEqual([movingEntity.eid]);

		staticEntity.loadComponent('movement', { speed: 100 });
		expect(system.getQueryEntityEids('onlyMovement')).toEqual([movingEntity.eid, staticEntity.eid]);

		staticEntity.removeComponent('movement');
		expect(system.getQueryEntityEids('onlyMovement')).toEqual([movingEntity.eid]);
	});

	it('query entity list updates when not query component is added/removed', () => {
		let system = useSystem(new StubSystem(world, mode, {
			required: ['health'],
			queries: {
				noMovement: {
					required: ['health'],
					not: ['movement'],
				},
			},
		}));

		createEntity({ maxHealth: 100, speed: 100 });
		let staticEntity = createEntity({ maxHealth: 100 });

		expect(system.getQueryEntityEids('noMovement')).toEqual([staticEntity.eid]);

		staticEntity.loadComponent('movement', { speed: 100 });
		expect(system.getQueryEntityEids('noMovement')).toEqual([]);

		staticEntity.removeComponent('movement');
		expect(system.getQueryEntityEids('noMovement')).toEqual([staticEntity.eid]);
	});

	// The main-thread bookkeeping that produces each run's delta; applyQueryDelta covers the worker side.
	describe('membership delta', () => {
		it('queues a newly matched entity as an add until the next run flushes it', () => {
			let system = useSystem(new StubSystem(world, mode, { required: ['health'] }));

			let entity = createEntity({ maxHealth: 100 });
			expect(system.getPendingDelta()).toEqual({ added: [entity.eid], removed: [] });

			system.run(0);

			expect(system.getPendingDelta()).toEqual({ added: [], removed: [] });
		});

		it('queues a removed entity so the worker drops it from its persistent list', () => {
			let system = useSystem(new StubSystem(world, mode, { required: ['health'] }));

			let entity = createEntity({ maxHealth: 100 });
			system.run(0);

			world.removeEntity(entity);

			expect(system.getPendingDelta()).toEqual({ added: [], removed: [entity.eid] });
		});

		it('cancels out an entity added and removed before it is ever sent', () => {
			let system = useSystem(new StubSystem(world, mode, { required: ['health'] }));

			let entity = createEntity({ maxHealth: 100 });
			world.removeEntity(entity);

			expect(system.getPendingDelta()).toEqual({ added: [], removed: [] });
		});

		it('re-queues an entity as an add (not a remove) when its components change after being sent', () => {
			let system = useSystem(new StubSystem(world, mode, {
				required: ['health'],
				queries: {
					moving: {
						required: ['movement'],
					},
				},
			}));

			let entity = createEntity({ maxHealth: 100 });
			system.run(0);

			entity.loadComponent('movement', { speed: 100 });

			expect(system.getPendingDelta().added).toEqual([entity.eid]);
			expect(system.getPendingDelta('moving').added).toEqual([entity.eid]);
		});

		it('still removes an entity re-queued by a component change and then removed in the same frame', () => {
			let system = useSystem(new StubSystem(world, mode, {
				required: ['health'],
				queries: {
					moving: {
						required: ['movement'],
					},
				},
			}));

			let entity = createEntity({ maxHealth: 100 });
			system.run(0);

			entity.loadComponent('movement', { speed: 100 });
			world.removeEntity(entity);

			expect(system.getPendingDelta()).toEqual({ added: [], removed: [entity.eid] });
			expect(system.getPendingDelta('moving')).toEqual({ added: [], removed: [] });
		});
	});

	// The update pipeline, where the backends genuinely differ (the real worker caches blocks by id and gets
	// only the id on later runs). Both must reach identical results.
	describe('run', () => {
		it('applies worker component changes after the run and refreshes existing query entries', async () => {
			let system = useSystem(new ComponentChangeSystem(world, mode));
			await initSystem(system);

			let entity = createEntity({ maxHealth: 100 });
			system.componentAction = 'add';
			system.run(16);
			await flush();

			expect(entity.components.movement?.speed).toEqual(42);
			expect(system.getQueryEntityEids('moving')).toEqual([entity.eid]);
			expect(system.getPendingDelta().added).toEqual([entity.eid]);

			// The add delta refreshes the already-cached main-query entry. The worker can therefore see the newly
			// optional movement block on this run and request its removal.
			system.componentAction = 'remove';
			system.run(16);
			await flush();

			expect(entity.components.movement).toBeUndefined();
			expect(system.getQueryEntityEids('moving')).toEqual([]);
			expect(system.getPendingDelta().added).toEqual([entity.eid]);
			expect(system.getPendingDelta('moving').removed).toEqual([entity.eid]);
		});

		it('runs the update, mutating shared memory and emitting events', async () => {
			let system = useSystem(new DamageSystem(world, mode));
			await initSystem(system);

			let entity = createEntity({ maxHealth: 100 });
			let events: Array<number> = [];
			entity.on('component-property-updated', (_component, _prop, value: number) => {
				events.push(value);
			});

			system.run(16);
			await flush();

			expect(entity.components.health?.health).toEqual(99);
			expect(events).toEqual([99]);
		});

		it('emits an update function\'s own event on the entity with its args', async () => {
			let system = useSystem(new DamageSystem(world, mode));
			await initSystem(system);

			let entity = createEntity({ maxHealth: 100 });
			let damaged: Array<Array<number>> = [];
			entity.on('damaged', (damage: number, health: number) => {
				damaged.push([damage, health]);
			});

			system.run(16);
			await flush();

			expect(damaged).toEqual([[1, 99]]);
		});

		it('resolves each entity\'s type from its shared block via world.getString', async () => {
			let system = useSystem(new TypeReadSystem(world, mode));
			await initSystem(system);

			// Two entities share a type (one interned ConstantString) and a third differs.
			let ship1 = createEntity({ type: 'Space Ship', maxHealth: 10 });
			let ship2 = createEntity({ type: 'Space Ship', maxHealth: 10 });
			let miner = createEntity({ type: 'Miner', maxHealth: 10 });

			// The interning promise: identical types point at the same allocation (equal pointers in the block).
			const typePointer = (entity: BaseEntity<Components>) =>
				world.registry.entity.memoryComponent.getBlock(entity.components.entity.index)[TYPE_INDEX];
			expect(typePointer(ship1)).toEqual(typePointer(ship2));
			expect(typePointer(ship1)).not.toEqual(typePointer(miner));

			let seen = new Map<number, string>();
			[ship1, ship2, miner].forEach(entity => {
				entity.on(TYPE_READ_EVENT, (type: string) => seen.set(entity.eid, type));
			});

			system.run(16);
			await flush();

			expect(seen.get(ship1.eid)).toEqual('Space Ship');
			expect(seen.get(ship2.eid)).toEqual('Space Ship');
			expect(seen.get(miner.eid)).toEqual('Miner');
		});

		// Games add some systems only once a session needs them, long after the world loaded.
		it('ships the heap and loaded entities to a system added after load', async () => {
			await world.load({ entities: [{ type: 'Space Ship', maxHealth: 10 }, { type: 'Miner', maxHealth: 10 }] });
			let system = useSystem(world.addSystem(new TypeReadSystem(world, mode)));
			await system.init();

			let seen: Array<string> = [];
			listOf(world.entities).forEach(entity => entity.on(TYPE_READ_EVENT, (type: string) => seen.push(type)));
			system.run(16);
			await vi.waitFor(() => expect(seen.sort()).toEqual(['Miner', 'Space Ship']));
		});

		it('draws from the world\'s shared random stream', async () => {
			let system = useSystem(new RandomSystem(world, mode));
			await initSystem(system);

			let entities = [createEntity({ maxHealth: 10 }), createEntity({ maxHealth: 10 })];
			let drawn: Array<number> = [];
			entities.forEach(entity => entity.on(RANDOM_DRAWN_EVENT, (value: number) => drawn.push(value)));

			const state = world.random.getState();
			const mainValue = world.random.uint32();
			system.run(16);
			await flush();

			const replay = new SharedRandom(new Uint32Array(RANDOM_STATE_LENGTH));
			replay.setState(state);
			expect([mainValue, ...drawn]).toEqual([replay.uint32(), replay.uint32(), replay.uint32()]);
			expect(world.random.getState().position).toEqual(state.position + 3);
		});

		// PerformanceTiming is driven off these two events, so both backends must report a run.
		it('reports the run to the world either side of dispatching its events', async () => {
			let system = useSystem(new DamageSystem(world, mode));
			await initSystem(system);

			let entity = createEntity({ maxHealth: 100 });
			let calls: Array<string> = [];
			let runTimes: Array<number> = [];
			world.on(`system-${system.name}-worker-finished`, (runTime: number) => {
				calls.push('run-finished');
				runTimes.push(runTime);
			});
			entity.on('component-property-updated', () => calls.push('events'));
			world.on(`system-${system.name}-worker-events-finished`, () => calls.push('events-finished'));

			system.run(16);
			await flush();

			expect(calls).toEqual(['run-finished', 'events', 'events-finished']);
			expect(runTimes.length).toEqual(1);
			expect(runTimes[0]).toBeGreaterThanOrEqual(0);
		});

		it('caches components across repeated runs', async () => {
			let system = useSystem(new DamageSystem(world, mode));
			await initSystem(system);

			let entity = createEntity({ maxHealth: 100 });

			system.run(16);
			await flush();
			system.run(16);
			await flush();

			// In worker mode the second run sends only the id, so this proves the cached-block path works.
			expect(entity.components.health?.health).toEqual(98);
		});

		// A removal sends a remove delta, so survivors must keep updating correctly across it.
		it('keeps updating the remaining entities after one is removed', async () => {
			let system = useSystem(new DamageSystem(world, mode));
			await initSystem(system);

			let survivor = createEntity({ maxHealth: 100 });
			let leaving = createEntity({ maxHealth: 100 });

			system.run(16);
			await flush();
			expect(survivor.components.health?.health).toEqual(99);
			expect(leaving.components.health?.health).toEqual(99);

			world.removeEntity(leaving);

			let survivorEvents = 0;
			survivor.on('component-property-updated', () => {
				survivorEvents++;
			});

			system.run(16);
			await flush();

			expect(survivor.components.health?.health).toEqual(98);
			expect(survivorEvents).toEqual(1);
			expect(system.isEntityInSystem(leaving)).toEqual(false);
		});

		it('passes per-run data through addDataToWorld', async () => {
			let system = useSystem(new DamageSystem(world, mode));
			system.damagePerRun = 5;
			await initSystem(system);

			let entity = createEntity({ maxHealth: 100 });

			system.run(16);
			await flush();

			expect(entity.components.health?.health).toEqual(95);
		});

		it('merges updateFunction.init\'s result onto the world on every run', async () => {
			let system = useSystem(new DamageSystem(world, mode, 7));
			await initSystem(system);

			let entity = createEntity({ maxHealth: 100 });

			system.run(16);
			await flush();
			expect(entity.components.health?.health).toEqual(93);

			system.run(16);
			await flush();
			expect(entity.components.health?.health).toEqual(86);
		});

		it('only runs the update for entities matching the system', async () => {
			let system = useSystem(new DamageSystem(world, mode));
			await initSystem(system);

			let matching = createEntity({ maxHealth: 100 });
			let ignored = createEntity({ speed: 100 });

			system.run(16);
			await flush();

			expect(matching.components.health?.health).toEqual(99);
			expect(ignored.components.health).toBeUndefined();
		});

		it('killEntityWorker removes the entity from the world', async () => {
			let system = useSystem(new KillSystem(world, mode));
			await initSystem(system);

			let entity = createEntity({ maxHealth: 100 });
			expect(world.entities.has(entity.eid)).toEqual(true);

			system.run(16);
			await flush();

			expect(world.entities.has(entity.eid)).toEqual(false);
			expect(system.isEntityInSystem(entity)).toEqual(false);
		});

		it('fires a died hook on the main thread when a worker system kills an entity', async () => {
			let system = useSystem(new KillSystem(world, mode));
			await initSystem(system);

			let died = vi.fn<() => void>();
			world.registry.health.died = (component, entity) => {
				// Killing only flags the entity dead; the health block is untouched and still readable here.
				expect(component.health).toEqual(100);
				expect(world.entities.get(entity.eid)).toBe(entity);
				died();
			};

			let entity = createEntity({ maxHealth: 100 });
			system.run(16);
			await flush();

			expect(died).toHaveBeenCalledTimes(1);
			expect(world.entities.has(entity.eid)).toEqual(false);
		});

		it('createEntityWorker adds the requested entity to the world', async () => {
			let system = useSystem(new SpawnSystem(world, mode));
			await initSystem(system);

			let entity = createEntity({ maxHealth: 100 });
			expect(world.entities.size).toEqual(1);

			system.run(16);
			await flush();

			expect(world.entities.size).toEqual(2);
			let spawned = listOf(world.entities).find(other => other !== entity);
			// The worker wrote the health block directly; the main thread adopted it (no re-allocation).
			expect(spawned?.components.health?.maxHealth).toEqual(10);
			expect(spawned?.components.health?.health).toEqual(10);
			// The entity component is built on the main thread when the descriptor is adopted, interning the type.
			expect(spawned?.components.entity.type).toEqual('Spawned');

			// It exists only after the run, so the system picks it up next run.
			expect(system.isEntityInSystem(spawned!)).toEqual(true);
		});

		// A worker that allocates off-thread must never be the one to grow the heap: the main thread keeps an empty
		// buffer fanned out ahead of each run so the worker's allocations land in a buffer every thread already holds.
		it('keeps a fanned-out spare heap buffer ahead of a worker that creates entities', async () => {
			let system = useSystem(new SpawnSystem(world, mode));
			await initSystem(system);
			createEntity({ maxHealth: 100 });

			// The world starts with a single, in-use buffer.
			expect(world.heap.buffers.some(buffer => buffer.isEmpty)).toEqual(false);

			world.update(16);

			if(mode === 'worker') {
				// Grown + fanned out synchronously, before the run message was posted to the worker.
				expect(world.heap.buffers.some(buffer => buffer.isEmpty)).toEqual(true);
			} else {
				// The main-thread fallback allocates on the main thread, where growth already fans out inline.
				expect(world.heap.buffers.some(buffer => buffer.isEmpty)).toEqual(false);
			}
			await flush();
		});

		// Regression: events for sub-query-only entities (absent from the main-query cache) must still route back
		// via the world's getEntityByEid fallback.
		it('routes a death event to an entity only present in a sub-query', async () => {
			let system = useSystem(new QueryTargetSystem(world, mode));
			await initSystem(system);

			// The killer is the only movement (main-query) entity; the target is health-only, so it lives in the
			// `targets` sub-query.
			createEntity({ speed: 100 });
			let target = createEntity({ maxHealth: 100 });
			expect(system.isEntityInSystem(target)).toEqual(false);

			let died = false;
			target.on('death', () => {
				died = true;
			});

			system.run(16);
			await flush();

			expect(died).toEqual(true);
			expect(world.entities.has(target.eid)).toEqual(false);
		});

		it('routes a component-property-updated event to an entity only present in a sub-query', async () => {
			let system = useSystem(new QueryTargetSystem(world, mode));
			await initSystem(system);

			createEntity({ speed: 100 });
			let target = createEntity({ maxHealth: 100 });
			expect(system.isEntityInSystem(target)).toEqual(false);

			let events: Array<number> = [];
			target.on('component-property-updated', (_component, _prop, value: number) => {
				events.push(value);
			});

			system.run(16);
			await flush();

			expect(events).toEqual([50]);
		});

		// An update that reports the same thing about most of its entities names it once and hands over ids; the
		// whole run arrives as one call on the system.
		describe('system events', () => {
			it('emits one event on the system carrying every entity id it happened to', async () => {
				let system = useSystem(new DamageSystem(world, mode));
				await initSystem(system);

				let first = createEntity({ maxHealth: 100 });
				let second = createEntity({ maxHealth: 100 });

				let batches: Array<Array<number>> = [];
				system.on(DAMAGED_ENTITIES_EVENT, (entityIds: Array<number>) => {
					batches.push(entityIds);
				});

				system.run(16);
				await flush();

				expect(batches).toEqual([[first.eid, second.eid]]);
				// Nothing travelled with the ids; the values are already in shared memory.
				expect(first.components.health?.health).toEqual(99);
				expect(second.components.health?.health).toEqual(99);
			});

			it('does not emit an event no entity reported this run', async () => {
				let system = useSystem(new DamageSystem(world, mode));
				await initSystem(system);

				createEntity({ speed: 100 });

				let called = 0;
				system.on(DAMAGED_ENTITIES_EVENT, () => {
					called++;
				});

				system.run(16);
				await flush();

				expect(called).toEqual(0);
			});

			it('reports a fresh batch each run rather than accumulating', async () => {
				let system = useSystem(new DamageSystem(world, mode));
				await initSystem(system);

				let entity = createEntity({ maxHealth: 100 });

				let batches: Array<Array<number>> = [];
				system.on(DAMAGED_ENTITIES_EVENT, (entityIds: Array<number>) => {
					batches.push(entityIds);
				});

				system.run(16);
				await flush();
				system.run(16);
				await flush();

				expect(batches).toEqual([[entity.eid], [entity.eid]]);
			});

			// System events dispatch ahead of per-entity ones, so a listener can still resolve an entity the same
			// run's `death` (a per-entity event) goes on to remove.
			it('emits before the per-entity events of the same run', async () => {
				let system = useSystem(new KillSystem(world, mode));
				await initSystem(system);

				let entity = createEntity({ maxHealth: 100 });

				let aliveWhenReported: boolean | undefined;
				system.on(KILLED_ENTITIES_EVENT, (entityIds: Array<number>) => {
					aliveWhenReported = entityIds.every(eid => !!world.getEntityByEid(eid));
				});

				system.run(16);
				await flush();

				expect(aliveWhenReported).toEqual(true);
				expect(world.entities.has(entity.eid)).toEqual(false);
			});
		});

		// User code throwing must not abort the run: surviving entities still update, and each failure is
		// logged + surfaced as a `system-error` event on the main thread.
		describe('queryChanged', () => {
			it('reports entities joining and leaving a sub-query', async () => {
				let system = useSystem(new QueryChangedSystem(world, mode));
				await initSystem(system);
				let added = record(system, `moving-${QUERY_ADDED_EVENT}`);
				let removed = record(system, `moving-${QUERY_REMOVED_EVENT}`);

				let entity = createEntity({ maxHealth: 100, speed: 100 });
				system.run(16);
				await flush();
				expect(added).toEqual([[entity.eid]]);
				expect(removed).toEqual([]);

				entity.removeComponent('movement');
				system.run(16);
				await flush();
				expect(added).toEqual([[entity.eid]]);
				expect(removed).toEqual([[entity.eid]]);
			});

			it('hands membership shipped with load to init instead of queryChanged', async () => {
				let entity = createEntity({ maxHealth: 100, speed: 100 });
				createEntity({ maxHealth: 100 });
				let system = useSystem(new QueryChangedSystem(world, mode));
				await initSystem(system);
				let added = record(system, `moving-${QUERY_ADDED_EVENT}`);
				let tracked = record(system, TRACKED_EVENT);
				let initial = record(system, INITIAL_ENTITIES_EVENT);

				system.run(16);
				await flush();

				expect(added).toEqual([]);
				expect(tracked).toEqual([[entity.eid]]);
				expect(initial).toEqual([eidsOf(system.entities)]);
			});

			it('is not called for a run where nothing changed', async () => {
				let system = useSystem(new QueryChangedSystem(world, mode));
				await initSystem(system);
				createEntity({ maxHealth: 100, speed: 100 });
				system.run(16);
				await flush();

				let added = record(system, `moving-${QUERY_ADDED_EVENT}`);
				let removed = record(system, `moving-${QUERY_REMOVED_EVENT}`);
				system.run(16);
				await flush();

				expect(added).toEqual([]);
				expect(removed).toEqual([]);
			});

			it('runs before preRun so worker-local state is current for the run', async () => {
				let system = useSystem(new QueryChangedSystem(world, mode));
				await initSystem(system);
				let tracked = record(system, TRACKED_EVENT);

				let first = createEntity({ maxHealth: 100, speed: 100 });
				let second = createEntity({ maxHealth: 100, speed: 100 });
				system.run(16);
				await flush();
				world.removeEntity(first);
				system.run(16);
				await flush();

				expect(tracked).toEqual([[first.eid, second.eid], [second.eid]]);
			});

			it('reports a failure with the queryChanged phase and still runs preRun', async () => {
				let errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
				let system = useSystem(new QueryChangedSystem(world, mode));
				system.failQueryChanged = true;
				await initSystem(system);
				let tracked = record(system, TRACKED_EVENT);
				let errors: Array<SystemError> = [];
				world.on('system-error', (error: SystemError) => errors.push(error));

				createEntity({ maxHealth: 100, speed: 100 });
				system.run(16);
				await flush();

				expect(errors.map(error => error.phase)).toEqual(['queryChanged']);
				expect(tracked).toEqual([]);
				errorSpy.mockRestore();
			});
		});

		describe('error handling', () => {
			let errorSpy: ReturnType<typeof vi.spyOn>;
			beforeEach(() => {
				errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
			});
			afterEach(() => {
				errorSpy.mockRestore();
			});

			it('keeps updating the other entities when one entity update throws', async () => {
				let system = useSystem(new ErrorSystem(world, mode));
				await initSystem(system);

				let poison = createEntity({ maxHealth: POISON_MAX_HEALTH });
				let survivor = createEntity({ maxHealth: 100 });

				let errors: Array<SystemError> = [];
				world.on('system-error', (error: SystemError) => errors.push(error));

				system.run(16);
				await flush();

				// The survivor still ran; the poison entity was left untouched.
				expect(survivor.components.health?.health).toEqual(99);
				expect(poison.components.health?.health).toEqual(POISON_MAX_HEALTH);

				expect(errors.length).toEqual(1);
				expect(errors[0].system).toEqual('ErrorSystem');
				expect(errors[0].entityId).toEqual(poison.eid);
				expect(errors[0].phase).toEqual('update');
				expect(errors[0].error.message).toEqual(`entity ${poison.eid} update failed`);
				expect(errorSpy).toHaveBeenCalled();
			});

			it('skips the entity loop when preRun throws', async () => {
				let system = useSystem(new ErrorSystem(world, mode));
				system.failPreRun = true;
				await initSystem(system);

				let entity = createEntity({ maxHealth: 100 });

				let errors: Array<SystemError> = [];
				world.on('system-error', (error: SystemError) => errors.push(error));

				system.run(16);
				await flush();

				// preRun failed, so no entity ran.
				expect(entity.components.health?.health).toEqual(100);
				expect(errors.length).toEqual(1);
				expect(errors[0].phase).toEqual('preRun');
			});
		});
	});
});

describe('worker startup failures', () => {
	let system: StubSystem;
	let systemErrors: Array<SystemError>;
	beforeEach(() => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const worker: Pick<Worker, 'onmessage' | 'onerror' | 'onmessageerror' | 'postMessage' | 'terminate'> = {
			onmessage: null,
			onerror: null,
			onmessageerror: null,
			postMessage: vi.fn<(message: unknown) => void>(),
			terminate: vi.fn<() => void>(),
		};
		const world = createTestWorld();
		systemErrors = [];
		world.on('system-error', (error: SystemError) => systemErrors.push(error));
		system = new StubSystem(world, 'worker', { required: [], getWorker: () => worker as Worker });
	});
	afterEach(() => {
		system.destroy();
		vi.restoreAllMocks();
	});

	it.each([
		{ reason: new TypeError('Missing dependency', { cause: () => {} }), message: 'Missing dependency', timing: 'during init' },
		{ reason: 'Dynamic import failed', message: 'Dynamic import failed', timing: 'during init' },
		{ reason: { callback: () => {} }, message: '[object Object]', timing: 'during init' },
		{ reason: undefined, message: 'undefined', timing: 'before init' },
		{ reason: new Error('Async task failed'), message: 'Async task failed', timing: 'after init' },
	])('forwards rejection "$message" received $timing', async ({ reason, message, timing }) => {
		const worker = system.worker as Worker;
		if(timing === 'after init') {
			worker.onmessage?.(new MessageEvent('message', { data: { type: 'init-complete' } }));
		}
		const promise = timing === 'during init' ? system.init() : undefined;
		let listener: ((event: PromiseRejectionEvent) => void) | undefined;
		let forwarded: EntitySystemWorkerMessage | undefined;
		const scope: EntitySystemWorkerScope = {
			onmessage: null,
			addEventListener: (type, handler) => {
				expect(type).toBe('unhandledrejection');
				listener = handler;
			},
			postMessage: data => {
				forwarded = structuredClone(data);
				worker.onmessage?.(new MessageEvent('message', { data: forwarded }));
			},
		};
		createEntitySystemWorker<Components, {}>(scope, () => {});
		expect(listener).toBeTypeOf('function');
		listener?.(Object.assign(new Event('unhandledrejection'), { reason, promise: Promise.resolve() }));

		expect(forwarded).toEqual({ type: 'unhandled-rejection', error: expect.objectContaining({ message }) });
		if(reason instanceof Error && forwarded?.type === 'unhandled-rejection') {
			expect(forwarded.error.name).toBe(reason.name);
			expect(forwarded.error.stack).toBe(reason.stack);
			expect(forwarded.error.cause).toBeUndefined();
		}
		expect(systemErrors).toEqual([{ system: 'StubSystem', error: expect.objectContaining({ message }), entityId: undefined, phase: 'unhandledRejection' }]);
		if(reason instanceof Error) {
			expect(systemErrors[0].error.stack).toBe(reason.stack);
		}
		if(timing === 'after init') {
			expect(system.init()).toBeUndefined();
		} else {
			await expect(promise ?? system.init()).rejects.toThrow('Worker StubSystem had an unhandled promise rejection');
			await expect(system.init()).rejects.toThrow('Worker StubSystem had an unhandled promise rejection');
		}
	});
	it.each([
		['error', 'before init'],
		['error', 'during init'],
		['messageerror', 'before init'],
		['messageerror', 'during init'],
	])('rejects and logs %s received %s', async (type, timing) => {
		const promise = timing === 'during init' ? system.init() : undefined;
		const worker = system.worker as Worker;
		const event = type === 'error'
			? Object.assign(new Event('error'), { message: 'Failed to load worker dependency', error: new Error('Missing dependency'), filename: '', lineno: 0, colno: 0 })
			: new MessageEvent('messageerror');
		if(event instanceof MessageEvent) {
			worker.onmessageerror?.(event);
		} else {
			worker.onerror?.(event);
		}

		await expect(promise ?? system.init()).rejects.toThrow('Worker StubSystem failed to load');
		await expect(system.init()).rejects.toThrow('Worker StubSystem failed to load');
		const expected = type === 'error' ? 'Missing dependency' : 'Worker StubSystem could not deserialize a message';
		expect(systemErrors).toEqual([{ system: 'StubSystem', error: expect.objectContaining({ message: expected }), entityId: undefined, phase: 'workerError' }]);
	});
	it.each([
		[{ message: 'Unexpected token', filename: 'https://game.test/assets/js/workers/fire.js', lineno: 3, colno: 14 }, 'Unexpected token', 'https://game.test/assets/js/workers/fire.js:3:14'],
		[{}, 'Worker StubSystem failed to load', undefined],
	])('rebuilds an error with a stack from an ErrorEvent without one: %o', (fields, message, frame) => {
		(system.worker as Worker).onerror?.(Object.assign(new Event('error'), { error: null }, fields) as ErrorEvent);

		expect(systemErrors[0].error.message).toBe(message);
		if(frame) {
			expect(systemErrors[0].error.stack).toBe(`Error: ${message}\n    at ${frame}`);
		}
	});
});

describe('worker message failures', () => {
	let system: StubSystem;
	let scope: EntitySystemWorkerScope;
	let systemErrors: Array<SystemError>;
	beforeEach(() => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const worker: Pick<Worker, 'onmessage' | 'onerror' | 'onmessageerror' | 'postMessage' | 'terminate'> = {
			onmessage: null,
			onerror: null,
			onmessageerror: null,
			postMessage: vi.fn<(message: unknown) => void>(message => scope.onmessage?.(new MessageEvent('message', { data: message }))),
			terminate: vi.fn<() => void>(),
		};
		scope = {
			onmessage: null,
			postMessage: data => (system.worker as Worker).onmessage?.(new MessageEvent('message', { data: structuredClone(data) })),
		};
		const world = createTestWorld();
		systemErrors = [];
		world.on('system-error', (error: SystemError) => systemErrors.push(error));
		system = new StubSystem(world, 'worker', { required: [], getWorker: () => worker as Worker });
	});
	afterEach(() => {
		system.destroy();
		vi.restoreAllMocks();
	});

	it('rejects loading and emits the worker error when load throws', async() => {
		const failure = new RangeError('Bad init data', { cause: () => {} });
		const init = vi.fn<() => void>(() => {
			throw failure;
		});
		createEntitySystemWorker<Components, {}>(scope, Object.assign(() => {}, { init }));

		await expect(system.finishLoading()).rejects.toThrow('Bad init data');
		expect(console.error).toHaveBeenCalled();
		expect(systemErrors).toEqual([{
			system: 'StubSystem', error: expect.objectContaining({ name: 'RangeError', message: 'Bad init data', stack: failure.stack }), entityId: undefined, phase: 'workerMessage',
		}]);
	});
});

class StubSystem extends EntityWorkerSystem<Components, {}> {
	constructor(world: TestWorld, mode: Mode, options: StubOptions) {
		super(world, {
			name: 'StubSystem',
			updateFunction: () => {},
			forceMainThread: mode === 'main-thread',
			getWorker: () => new Worker(NOOP_WORKER_URL, { type: 'module' }),

			...options,
		});
	}

	getQueryEntityEids(queryName: string): Array<number> {
		const queryEntities = Reflect.get(this, 'queryEntities') as { [key: string]: Map<number, BaseEntity<Components>> };
		const list = queryEntities[queryName];
		return list ? eidsOf(list) : [];
	}

	// The next run()'s pending delta, resolved to eids. Defaults to the main query (internal key '___main').
	getPendingDelta(queryName = '___main'): { added: Array<number>, removed: Array<number> } {
		const deltas = Reflect.get(this, 'queryDeltas') as { [key: string]: { added: Set<BaseEntity<Components>>, removed: Set<number> } };
		const delta = deltas[queryName];
		return {
			added: delta ? Array.from(delta.added, entity => entity.eid) : [],
			removed: delta ? Array.from(delta.removed) : [],
		};
	}
}

class DamageSystem extends EntityWorkerSystem<Components, { health: Int32Array }, DamageWorld, DamageInitData> {
	damagePerRun?: number;

	constructor(world: TestWorld, mode: Mode, initDamage?: number) {
		super(world, {
			name: 'DamageSystem',
			required: ['health'],
			updateFunction: damageUpdate,
			forceMainThread: mode === 'main-thread',
			getWorker: () => new Worker(DAMAGE_WORKER_URL, { type: 'module' }),
			getInitData: initDamage === undefined ? undefined : () => ({ damage: initDamage }),
		});
	}

	addDataToWorld(world: DamageWorld): void {
		if(this.damagePerRun !== undefined) {
			world.damage = this.damagePerRun;
		}
	}
}

class KillSystem extends EntityWorkerSystem<Components, { health: Int32Array, entity?: Uint32Array }> {
	constructor(world: TestWorld, mode: Mode) {
		super(world, {
			name: 'KillSystem',
			required: ['health'],
			// entity is pulled in so killEntityWorker can reach its block.
			optional: ['entity'],
			updateFunction: killUpdate,
			forceMainThread: mode === 'main-thread',
			getWorker: () => new Worker(KILL_WORKER_URL, { type: 'module' }),
		});
	}
}

class SpawnSystem extends EntityWorkerSystem<Components, { health: Int32Array }> {
	constructor(world: TestWorld, mode: Mode) {
		super(world, {
			name: 'SpawnSystem',
			required: ['health'],
			updateFunction: spawnUpdate,
			createsEntities: true,
			forceMainThread: mode === 'main-thread',
			getWorker: () => new Worker(SPAWN_WORKER_URL, { type: 'module' }),
		});
	}
}

class QueryTargetSystem extends EntityWorkerSystem<Components, { movement: Float32Array }> {
	constructor(world: TestWorld, mode: Mode) {
		super(world, {
			name: 'QueryTargetSystem',
			required: ['movement'],
			updateFunction: queryTargetUpdate,
			forceMainThread: mode === 'main-thread',
			getWorker: () => new Worker(QUERY_TARGET_WORKER_URL, { type: 'module' }),
			queries: {
				// entity is pulled in so killEntityWorker can reach the target's block.
				targets: {
					required: ['health'],
					not: ['movement'],
					optional: ['entity'],
				},
			},
		});
	}
}

class ErrorSystem extends EntityWorkerSystem<Components, { health: Int32Array }, ErrorWorld> {
	failPreRun = false;

	constructor(world: TestWorld, mode: Mode) {
		super(world, {
			name: 'ErrorSystem',
			required: ['health'],
			updateFunction: errorUpdate,
			forceMainThread: mode === 'main-thread',
			getWorker: () => new Worker(ERROR_WORKER_URL, { type: 'module' }),
		});
	}

	addDataToWorld(world: ErrorWorld): void {
		world.failPreRun = this.failPreRun;
	}
}

class QueryChangedSystem extends EntityWorkerSystem<Components, { health: Int32Array }, QueryChangedWorld> {
	failQueryChanged = false;

	constructor(world: TestWorld, mode: Mode) {
		super(world, {
			name: 'QueryChangedSystem',
			required: ['health'],
			queries: {
				moving: { required: ['movement'] },
			},
			updateFunction: queryChangedUpdate,
			forceMainThread: mode === 'main-thread',
			getWorker: () => new Worker(QUERY_CHANGED_WORKER_URL, { type: 'module' }),
		});
	}

	addDataToWorld(world: QueryChangedWorld): void {
		world.failQueryChanged = this.failQueryChanged;
	}
}

class TypeReadSystem extends EntityWorkerSystem<Components, { entity: Uint32Array }> {
	constructor(world: TestWorld, mode: Mode) {
		super(world, {
			name: 'TypeReadSystem',
			required: ['entity'],
			updateFunction: typeReadUpdate,
			forceMainThread: mode === 'main-thread',
			getWorker: () => new Worker(TYPE_READ_WORKER_URL, { type: 'module' }),
		});
	}
}

class RandomSystem extends EntityWorkerSystem<Components, { entity: Uint32Array }> {
	constructor(world: TestWorld, mode: Mode) {
		super(world, {
			name: 'RandomSystem',
			required: ['entity'],
			updateFunction: randomUpdate,
			forceMainThread: mode === 'main-thread',
			getWorker: () => new Worker(RANDOM_WORKER_URL, { type: 'module' }),
		});
	}
}

class ComponentChangeSystem extends EntityWorkerSystem<
	Components,
	Pick<ComponentArrays, 'health'> & Partial<Pick<ComponentArrays, 'movement'>>,
	ComponentChangeWorld
> {
	componentAction?: 'add' | 'remove';

	constructor(world: TestWorld, mode: Mode) {
		super(world, {
			name: 'ComponentChangeSystem',
			required: ['health'],
			optional: ['movement'],
			queries: {
				moving: { required: ['movement'] },
			},
			updateFunction: componentChangeUpdate,
			addsComponents: true,
			forceMainThread: mode === 'main-thread',
			getWorker: () => new Worker(COMPONENT_CHANGE_WORKER_URL, { type: 'module' }),
		});
	}

	addDataToWorld(world: ComponentChangeWorld): void {
		world.componentAction = this.componentAction;
	}

	getQueryEntityEids(queryName: string): Array<number> {
		return eidsOf(this.queryEntities[queryName]);
	}

	getPendingDelta(queryName = '___main'): { added: Array<number>, removed: Array<number> } {
		const deltas = Reflect.get(this, 'queryDeltas') as { [key: string]: { added: Set<BaseEntity<Components>>, removed: Set<number> } };
		const delta = deltas[queryName];
		return {
			added: delta ? Array.from(delta.added, entity => entity.eid) : [],
			removed: delta ? Array.from(delta.removed) : [],
		};
	}
}

describe('worker run crashes', () => {
	it('replies with a failed run carrying the error instead of never completing', () => {
		const posted: Array<EntitySystemWorkerMessage> = [];
		const scope: EntitySystemWorkerScope = { onmessage: null, postMessage: message => posted.push(structuredClone(message)) };
		createEntitySystemWorker<Components, {}>(scope, () => {});

		// No entity delta, so the worker throws before reaching any user code.
		scope.onmessage?.(new MessageEvent('message', { data: { type: 'run', generation: 4, world: {}, queries: {} } }));

		expect(posted).toEqual([{
			type: 'run-complete', generation: 4, runTime: 0, events: [], systemEvents: {}, created: [], componentChanges: [],
			errors: [{ error: expect.any(TypeError), phase: 'run' }], workFailed: true,
		}]);
	});
});
