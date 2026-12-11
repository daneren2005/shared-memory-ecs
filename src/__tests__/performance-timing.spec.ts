import { vi } from 'vitest';
import { PerformanceTiming, System } from '../index';
import type { PerformanceStats } from '../index';
import type { EntityWorkBatch } from '../systems/workers/entity-system-worker-message';
import { createTestWorld, type Components, type TestWorld } from './fixtures/components';

// performance.now() is driven by hand: each call shifts the next entry off `clock`, so a test can dictate
// exactly how long an update or dispatch "took".
let clock: Array<number> = [];
beforeEach(() => {
	clock = [];
	vi.spyOn(performance, 'now').mockImplementation(() => clock.length ? clock.shift()! : 0);
});
afterEach(() => {
	vi.restoreAllMocks();
});

describe('performance timing', () => {
	it('reports a complete batched pass as one sample across reporting windows', () => {
		const world = createTestWorld();
		world.addSystem(new NoopSystem(world, 'batched'));
		world.addSystem(new NoopSystem(world, 'other'));
		const timing = new PerformanceTiming(world, { autoUpdate: false });

		emitRun(world, 'batched', 3, 1, { first: true, last: false });
		emitRun(world, 'other', 7, 2);
		let stats = timing.flush();
		expect(stats.systems[0].run.samples).toBe(0);
		expect(stats.systems[0].events.samples).toBe(0);
		expect(stats.systems[1].run.avg).toBe(7);

		emitRun(world, 'batched', 5, 2, { first: false, last: false });
		stats = timing.flush();
		expect(stats.systems[0].run.samples).toBe(0);
		expect(stats.systems[0].events.samples).toBe(0);

		emitRun(world, 'batched', 4, 3, { first: false, last: true });
		stats = timing.flush();
		expect(stats.systems[0].run).toEqual({ avg: 12, min: 12, max: 12, samples: 1 });
		expect(stats.systems[0].events).toEqual({ avg: 6, min: 6, max: 6, samples: 1 });
		// `other` didn't run this window, so its held figures still count.
		expect(stats.events).toEqual({ avg: 8, min: 8, max: 8, samples: 2 });

		emitRun(world, 'batched', 8, 4, { first: true, last: false });
		emitRun(world, 'batched', 2, 1, { first: false, last: true });
		emitRun(world, 'batched', 6, 2, { first: true, last: true });
		stats = timing.flush();
		expect(stats.systems[0].run).toEqual({ avg: 8, min: 6, max: 10, samples: 2 });
		expect(stats.systems[0].events).toEqual({ avg: 3.5, min: 2, max: 5, samples: 2 });
	});

	it('drops partial totals on reset and when a new pass replaces an abandoned pass', () => {
		const world = createTestWorld();
		world.addSystem(new NoopSystem(world, 'batched'));
		const timing = new PerformanceTiming(world, { autoUpdate: false });
		emitRun(world, 'batched', 3, 1, { first: true, last: false });
		timing.reset();
		emitRun(world, 'batched', 5, 2, { first: false, last: true });
		let stats = timing.flush();
		expect(stats.systems[0].run.avg).toBe(5);
		expect(stats.systems[0].events.avg).toBe(2);

		emitRun(world, 'batched', 20, 10, { first: true, last: false });
		emitRun(world, 'batched', 4, 3, { first: true, last: true });
		stats = timing.flush();
		expect(stats.systems[0].run).toEqual({ avg: 4, min: 4, max: 4, samples: 1 });
		expect(stats.systems[0].events).toEqual({ avg: 3, min: 3, max: 3, samples: 1 });
	});

	it('flushes every timing on an external reporting boundary, including while paused', () => {
		const world = createTestWorld();
		world.addSystem(new NoopSystem(world, 'first'));
		const timing = new PerformanceTiming(world, { autoUpdate: false });
		const updated = vi.fn<(stats: PerformanceStats) => void>();
		timing.on('stats-updated', updated);

		clock = [0, 2, 0, 6];
		world.update(1_000);
		world.update(1_000);
		emitRun(world, 'first', 7, 3);
		expect(updated).not.toHaveBeenCalled();
		expect(timing.stats.update.samples).toBe(0);

		const first = timing.flush();
		expect(first).toBe(timing.stats);
		expect(first.update).toEqual({ avg: 4, min: 2, max: 6, samples: 2 });
		expect(first.systems[0].run.max).toBe(7);
		expect(first.systems[0].events.max).toBe(3);
		expect(first.events.max).toBe(3);
		expect(updated).toHaveBeenCalledExactlyOnceWith(first);

		world.pause();
		world.update(1_000);
		const paused = timing.flush();
		expect(paused.update).toEqual({ avg: 0, min: 0, max: 0, samples: 0 });
		expect(paused.systems[0].run).toEqual(first.systems[0].run);
		expect(paused.events).toEqual(first.events);
		expect(updated).toHaveBeenCalledTimes(2);
		expect(first.update.max).toBe(6);
	});

	it('holds the last run of a slow system until it runs again', () => {
		const world = createTestWorld();
		world.addSystem(new NoopSystem(world, 'slow', 5_000));
		const timing = new PerformanceTiming(world, { autoUpdate: false });

		emitRun(world, 'slow', 7, 3);
		clock = [0, 0];
		world.update(1_000);
		expect(timing.flush().systems[0].run).toEqual({ avg: 7, min: 7, max: 7, samples: 1 });
		for(let i = 0; i < 4; i++) {
			clock = [0, 0];
			world.update(1_000);
			const stats = timing.flush();
			expect(stats.systems[0].run.avg).toBe(7);
			expect(stats.systems[0].events.avg).toBe(3);
		}

		emitRun(world, 'slow', 9, 1);
		clock = [0, 0];
		world.update(1_000);
		expect(timing.flush().systems[0].run).toEqual({ avg: 9, min: 9, max: 9, samples: 1 });
	});

	it('drops held figures once a system misses two intervals', () => {
		const world = createTestWorld();
		world.addSystem(new NoopSystem(world, 'slow', 2_000));
		const timing = new PerformanceTiming(world, { autoUpdate: false });

		emitRun(world, 'slow', 7, 3);
		clock = [0, 0];
		world.update(4_000);
		expect(timing.flush().systems[0].run.avg).toBe(7);

		clock = [0, 0];
		world.update(1);
		const stats = timing.flush();
		expect(stats.systems[0].run).toEqual({ avg: 0, min: 0, max: 0, samples: 0 });
		expect(stats.systems[0].events).toEqual({ avg: 0, min: 0, max: 0, samples: 0 });
	});

	it('does not publish a manual snapshot after destruction', () => {
		const world = createTestWorld();
		const timing = new PerformanceTiming(world, { autoUpdate: false });
		const updated = vi.fn<(stats: PerformanceStats) => void>();
		timing.on('stats-updated', updated);
		const previous = timing.stats;
		timing.destroy();
		expect(timing.flush()).toBe(previous);
		expect(updated).not.toHaveBeenCalled();
	});

	it('collects update times and reports them once the window elapses', () => {
		let world = createTestWorld();
		let timing = new PerformanceTiming(world);
		let snapshots: Array<PerformanceStats> = [];
		timing.on('stats-updated', (stats: PerformanceStats) => snapshots.push(stats));

		clock = [0, 2, 0, 6, 0, 4];
		world.update(400);
		expect(snapshots.length).toEqual(0);
		world.update(400);
		expect(snapshots.length).toEqual(0);
		world.update(400);

		expect(snapshots.length).toEqual(1);
		expect(timing.stats.update).toEqual({ avg: 4, min: 2, max: 6, samples: 3 });
		expect(snapshots[0]).toBe(timing.stats);
	});

	it('starts a fresh window after reporting', () => {
		let world = createTestWorld();
		let timing = new PerformanceTiming(world);

		clock = [0, 5, 0, 9];
		world.update(1_000);
		expect(timing.stats.update).toEqual({ avg: 5, min: 5, max: 5, samples: 1 });

		world.update(1_000);
		expect(timing.stats.update).toEqual({ avg: 9, min: 9, max: 9, samples: 1 });
	});

	it('honors a configured window size', () => {
		let world = createTestWorld();
		let timing = new PerformanceTiming(world, { ticksBetweenUpdates: 100 });

		clock = [0, 3];
		world.update(100);
		expect(timing.stats.update.samples).toEqual(1);
	});

	it('ignores frames the world was paused for', () => {
		let world = createTestWorld();
		let timing = new PerformanceTiming(world, { ticksBetweenUpdates: 100 });

		world.pause();
		clock = [0, 3, 0, 3];
		world.update(100);
		world.update(100);
		expect(timing.stats.update.samples).toEqual(0);

		world.resume();
		clock = [0, 7];
		world.update(100);
		expect(timing.stats.update).toEqual({ avg: 7, min: 7, max: 7, samples: 1 });
	});

	it('tracks each system run and its event handling separately', () => {
		let world = createTestWorld();
		world.addSystem(new NoopSystem(world, 'first'));
		world.addSystem(new NoopSystem(world, 'second'));
		let timing = new PerformanceTiming(world, { ticksBetweenUpdates: 100 });

		clock = [0, 0];
		emitRun(world, 'first', 3, 1);
		emitRun(world, 'second', 5, 4);
		world.update(100);

		expect(timing.stats.systems).toEqual([
			{
				name: 'first',
				run: { avg: 3, min: 3, max: 3, samples: 1 },
				events: { avg: 1, min: 1, max: 1, samples: 1 },
				// One frame has no wall-clock span to divide by yet.
				load: { run: 0, events: 0 },
			},
			{
				name: 'second',
				run: { avg: 5, min: 5, max: 5, samples: 1 },
				events: { avg: 4, min: 4, max: 4, samples: 1 },
				load: { run: 0, events: 0 },
			},
		]);
		expect(timing.getSystemStats('second')?.run.avg).toEqual(5);
		expect(timing.getSystemStats('missing')).toBeUndefined();
	});

	it('combines every system event time into one stat', () => {
		let world = createTestWorld();
		world.addSystem(new NoopSystem(world, 'first'));
		world.addSystem(new NoopSystem(world, 'second'));
		let timing = new PerformanceTiming(world, { ticksBetweenUpdates: 100 });

		clock = [0, 0];
		emitRun(world, 'first', 1, 2);
		emitRun(world, 'first', 1, 6);
		emitRun(world, 'second', 1, 3);
		emitRun(world, 'second', 1, 5);
		world.update(100);

		// Summed from per-system figures, not sampled per frame.
		expect(timing.stats.events).toEqual({ avg: 8, min: 5, max: 11, samples: 4 });
	});

	it('reports zeroes for a system that never ran off thread', () => {
		let world = createTestWorld();
		world.addSystem(new NoopSystem(world, 'main-thread'));
		let timing = new PerformanceTiming(world, { ticksBetweenUpdates: 100 });

		clock = [0, 0];
		world.update(100);

		expect(timing.stats.systems).toEqual([{
			name: 'main-thread',
			run: { avg: 0, min: 0, max: 0, samples: 0 },
			events: { avg: 0, min: 0, max: 0, samples: 0 },
			load: { run: 0, events: 0 },
		}]);
		expect(timing.stats.events).toEqual({ avg: 0, min: 0, max: 0, samples: 0 });
	});

	it('follows systems added and removed after it was created', () => {
		let world = createTestWorld();
		let timing = new PerformanceTiming(world, { ticksBetweenUpdates: 100 });
		world.addSystem(new NoopSystem(world, 'late'));

		clock = [0, 0];
		emitRun(world, 'late', 2, 1);
		world.update(100);
		expect(timing.stats.systems.length).toEqual(1);
		expect(timing.stats.systems[0].run.avg).toEqual(2);

		world.removeSystem('late');
		clock = [0, 0];
		// Untracked now, so its report is dropped.
		emitRun(world, 'late', 9, 9);
		world.update(100);
		expect(timing.stats.systems).toEqual([]);
	});

	it('stops collecting once destroyed', () => {
		let world = createTestWorld();
		world.addSystem(new NoopSystem(world, 'first'));
		let timing = new PerformanceTiming(world, { ticksBetweenUpdates: 100 });

		timing.destroy();
		clock = [0, 5];
		emitRun(world, 'first', 3, 1);
		world.update(100);

		expect(timing.stats.update.samples).toEqual(0);
		expect(timing.stats.systems).toEqual([]);
	});

	it('throws away collected samples on reset', () => {
		let world = createTestWorld();
		let timing = new PerformanceTiming(world, { ticksBetweenUpdates: 200 });

		clock = [0, 5];
		world.update(100);
		timing.reset();

		clock = [0, 9];
		world.update(100);
		expect(timing.stats.update.samples).toEqual(0);

		clock = [0, 11];
		world.update(100);
		expect(timing.stats.update).toEqual({ avg: 10, min: 9, max: 11, samples: 2 });
	});

	it('reports busy time as a fraction of the wall-clock window', () => {
		const world = createTestWorld();
		world.addSystem(new NoopSystem(world, 'every-frame'));
		const timing = new PerformanceTiming(world, { autoUpdate: false });

		frameEndingAt(world, 0, 4);
		frameEndingAt(world, 500, 4);
		frameEndingAt(world, 1_000, 4);
		emitRun(world, 'every-frame', 8, 2);

		const stats = timing.flush();
		expect(stats.systems[0].load).toEqual({ run: 0.008, events: 0.002 });
		expect(stats.load).toEqual({ update: 0.012, workers: 0.008, events: 0.002 });
	});

	it('spreads a slow system run over the wall time since its previous run', () => {
		const world = createTestWorld();
		world.addSystem(new NoopSystem(world, 'slow', 5_000));
		const timing = new PerformanceTiming(world, { autoUpdate: false });

		frameEndingAt(world, 0);
		for(let second = 1; second < 5; second++) {
			frameEndingAt(world, second * 1_000);
			expect(timing.flush().systems[0].load.run).toBe(0);
		}

		frameEndingAt(world, 5_000);
		emitRun(world, 'slow', 20, 5);
		let stats = timing.flush();
		expect(stats.systems[0].load).toEqual({ run: 0.004, events: 0.001 });
		expect(stats.load.workers).toBe(0.004);

		frameEndingAt(world, 6_000);
		stats = timing.flush();
		expect(stats.systems[0].load).toEqual({ run: 0.004, events: 0.001 });
	});

	it('does not count time spent paused as idle', () => {
		const world = createTestWorld();
		world.addSystem(new NoopSystem(world, 'every-frame'));
		const timing = new PerformanceTiming(world, { autoUpdate: false });

		frameEndingAt(world, 0);
		frameEndingAt(world, 1_000);
		world.pause();
		clock = [3_000];
		world.update(1_000);
		world.resume();
		frameEndingAt(world, 5_000);
		frameEndingAt(world, 6_000);
		emitRun(world, 'every-frame', 20, 0);

		expect(timing.flush().systems[0].load.run).toBe(0.01);
	});
});

function frameEndingAt(world: TestWorld, end: number, updateTime = 0) {
	clock = [end - updateTime, end];
	world.update(1_000);
}

// Fakes one worker run of `name` (taking `runTime`) whose events then take `eventTime`, via the same events
// EntityWorkerSystem emits around a dispatch.
function emitRun(world: TestWorld, name: string, runTime: number, eventTime: number, batch?: Pick<EntityWorkBatch, 'first' | 'last'>) {
	clock.unshift(0, eventTime);
	world.emit(`system-${name}-worker-finished`, runTime, batch);
	world.emit(`system-${name}-worker-events-finished`, runTime, batch);
}

class NoopSystem extends System<Components> {
	constructor(world: TestWorld, name: string, deltaBetweenRuns = 0) {
		super(world, { name, deltaBetweenRuns });
	}

	run() {}
}
