import type MemoryHeap from '@daneren2005/shared-memory-objects/memory-heap';
import type { GrowBufferData, MemoryHeapMemory } from '@daneren2005/shared-memory-objects/memory-heap';
import type { ComponentTypedArray } from '../../memory-component';
import type SharedRandom from '../../shared-random';
import type { WorkerEntityClassRegistry } from '../../entity-class';
import type { WorldSharedMemory } from '../../world';
import type { EntityWorkerSystemWorld } from '../entity-worker-system';

export interface WorkerMemoryLoad {
	heap?: MemoryHeapMemory
	sharedMemory?: WorldSharedMemory
	factoryConfigs?: { [type: string]: Record<string, unknown> }
	factoryClasses?: WorkerEntityClassRegistry
	addsComponents?: boolean
}

export interface WorkerBlockSource {
	getBlock(index: number): ComponentTypedArray
}

// How a worker reaches the world's shared memory: HeapWorkerMemory rebuilds the full heap, ViewWorkerMemory (for
// createReadOnlyEntitySystemWorker) only reads it.
export interface WorkerMemory {
	load(message: WorkerMemoryLoad): void
	addSharedBuffer(buffer: GrowBufferData): void
	readonly pools: { [name: string]: WorkerBlockSource }
	// Undefined while the string sits in a buffer this worker has not been sent yet.
	getString(pointer: number): string | undefined
	readonly random: SharedRandom
	readonly heap?: MemoryHeap
	// Adds the off-thread allocation hooks to a run's world.
	prepareRun?(world: EntityWorkerSystemWorld): void
}
