import MemoryHeap from '@daneren2005/shared-memory-objects/memory-heap';
import type AllocatedMemory from '@daneren2005/shared-memory-objects/allocated-memory';
import type { GrowBufferData } from '@daneren2005/shared-memory-objects/memory-heap';
import ConstantStringCache from '../../constant-string-cache';
import MemoryComponent from '../../memory-component';
import SharedRandom, { RANDOM_STATE_LENGTH } from '../../shared-random';
import type { WorkerComponentDefinitionMap } from '../../component-definition';
import { buildWorkerComponent, buildWorkerEntity, type FactoryConfigs } from '../../actions/build-worker-entity';
import type { WorkerEntityClassRegistry } from '../../entity-class';
import type { EntityWorkerSystemWorld, WorkerAllocator } from '../entity-worker-system';
import type { EntitySystemWorkerScope } from './create-entity-system-worker';
import type { WorkerMemory, WorkerMemoryLoad } from './worker-memory';

// The full heap, for a worker that allocates off-thread (creating entities, adding components, growing a heap-backed
// structure such as a spatial map) or rebuilds one from world.heap.
export default class HeapWorkerMemory implements WorkerMemory {
	heap: MemoryHeap | undefined;
	pools: { [name: string]: MemoryComponent } = {};
	// Placeholder until load ships the world's shared state.
	random = new SharedRandom(new Uint32Array(RANDOM_STATE_LENGTH));
	private stringCache: ConstantStringCache | undefined;
	private eidCounter: AllocatedMemory | undefined;
	private factoryConfigs: FactoryConfigs | undefined;
	private factoryClasses: WorkerEntityClassRegistry | undefined;
	private addsComponents = false;
	private readonly allocator: WorkerAllocator = {
		allocateEid: () => this.eidCounter ? Atomics.add(this.eidCounter.data, 0, 1) + 1 : 0,
		allocateComponentBlock: (name, values) => this.pools[name].create(values),
	};
	private readonly scope: EntitySystemWorkerScope;
	private readonly definitions: WorkerComponentDefinitionMap | undefined;

	constructor(scope: EntitySystemWorkerScope, definitions?: WorkerComponentDefinitionMap) {
		this.scope = scope;
		this.definitions = definitions;
	}

	load(message: WorkerMemoryLoad) {
		if(message.heap) {
			const heap = new MemoryHeap(message.heap);
			this.heap = heap;
			this.stringCache = new ConstantStringCache(heap);
			// Report any buffer this worker grows (while allocating off-thread) back to the main thread, which adopts
			// it and fans it out to sibling workers.
			heap.addOnGrowBufferHandlers(buffer => this.scope.postMessage({ type: 'grow-buffer-from-worker', buffer }));
		}
		if(this.heap && message.sharedMemory) {
			this.pools = {};
			for(const [name, memory] of Object.entries(message.sharedMemory.components)) {
				this.pools[name] = MemoryComponent.fromSharedMemory(this.heap, memory);
			}
			this.eidCounter = this.heap.getSharedAlloc(message.sharedMemory.eidCounter);
			this.random = SharedRandom.fromSharedMemory(this.heap, message.sharedMemory.random);
		}
		this.factoryConfigs = message.factoryConfigs;
		this.factoryClasses = message.factoryClasses;
		this.addsComponents = !!message.addsComponents;
	}

	// Never replace a buffer this worker already holds: the main thread fans a worker-grown buffer back out to every
	// worker (including the one that grew it), and overwriting our own live MemoryBuffer would discard its allocation
	// bookkeeping. The SharedArrayBuffer at that position is already the same one.
	addSharedBuffer(buffer: GrowBufferData) {
		if(this.heap && this.heap.buffers[buffer.bufferPosition] === undefined) {
			this.heap.addSharedBuffer(buffer);
		}
	}

	getString(pointer: number): string | undefined {
		return this.stringCache?.getString(pointer);
	}

	prepareRun(world: EntityWorkerSystemWorld) {
		const { allocator, definitions, factoryConfigs, factoryClasses } = this;
		world.allocate = allocator;
		// Only a system registered with createsEntities (factoryConfigs shipped) whose worker entry passed the
		// component definitions can create entities from a config.
		if(factoryConfigs && definitions) {
			world.buildEntityDescriptor = config => buildWorkerEntity(config, factoryConfigs, definitions, allocator, factoryClasses);
		}
		if(this.addsComponents && definitions) {
			world.buildComponentDescriptor = (name, config) => buildWorkerComponent(name, config, definitions, allocator);
		}
	}
}
