import MemoryView from '@daneren2005/shared-memory-objects/memory-view';
import SharedPoolView from '@daneren2005/shared-memory-objects/shared-pool-view';
import { CONSTANT_STRING_ALLOCATE_COUNT, readConstantString } from '@daneren2005/shared-memory-objects/constant-string-reader';
import type { GrowBufferData } from '@daneren2005/shared-memory-objects/memory-heap';
import type { ComponentTypedArray } from '../../memory-component';
import SharedRandom, { RANDOM_STATE_LENGTH } from '../../shared-random';
import type { WorkerBlockSource, WorkerMemory, WorkerMemoryLoad } from './worker-memory';

// The default WorkerMemory: reads blocks, strings and the RNG straight from the shared buffers.
export default class ViewWorkerMemory implements WorkerMemory {
	pools: { [name: string]: WorkerBlockSource } = {};
	// Placeholder until load ships the world's shared state.
	random = new SharedRandom(new Uint32Array(RANDOM_STATE_LENGTH));
	private view: MemoryView | undefined;
	private strings = new Map<number, string>();

	load(message: WorkerMemoryLoad) {
		if(message.heap) {
			this.view = new MemoryView(message.heap);
			this.strings.clear();
		}
		const view = this.view;
		if(view && message.sharedMemory) {
			this.pools = {};
			for(const [name, memory] of Object.entries(message.sharedMemory.components)) {
				const pool = new SharedPoolView<ComponentTypedArray>(view, memory);
				this.pools[name] = { getBlock: index => pool.at(index) };
			}
			const random = view.getUint32Array({ ...message.sharedMemory.random, length: RANDOM_STATE_LENGTH });
			if(!random) {
				throw new Error('SharedRandom memory is not in this heap');
			}
			this.random = new SharedRandom(random);
		}
	}

	addSharedBuffer(buffer: GrowBufferData) {
		if(this.view && this.view.buffers[buffer.bufferPosition] === undefined) {
			this.view.addSharedBuffer(buffer);
		}
	}

	getString(pointer: number): string | undefined {
		if(pointer === 0) {
			return '';
		}
		const cached = this.strings.get(pointer);
		if(cached !== undefined) {
			return cached;
		}

		const view = this.view;
		const header = view?.getPointerUint32Array(pointer, CONSTANT_STRING_ALLOCATE_COUNT);
		if(!view || !header) {
			return undefined;
		}
		const value = readConstantString(header, view.positionBits, position => view.buffers[position]);
		if(value !== undefined) {
			this.strings.set(pointer, value);
		}
		return value;
	}
}
