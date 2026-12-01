import { BaseWorld, System, assignStaggeredPhases } from '../../index';
import { registry, type Components, type TestWorld } from '../../__tests__/fixtures/components';

const SLOT_MS = 62.5;
const FRAME_MS = 62.5;

class RunTimesSystem extends System<Components> {
	runTimes: Array<number> = [];

	run(): void {
		this.runTimes.push(this.world.gameTime);
	}
}

function addSystems(world: TestWorld, periods: Array<number>) {
	return periods.map((period, i) => world.addSystem(new RunTimesSystem(world, { name: `S${i}`, deltaBetweenRuns: period })));
}

function step(world: TestWorld, totalMs: number) {
	for(let elapsed = 0; elapsed < totalMs; elapsed += FRAME_MS) {
		world.update(FRAME_MS);
	}
}

// How many systems came due in the busiest frame.
function peakRunsPerFrame(systems: Array<RunTimesSystem>) {
	const perFrame = new Map<number, number>();
	for(const time of systems.flatMap(system => system.runTimes)) {
		perFrame.set(time, (perFrame.get(time) ?? 0) + 1);
	}
	return Math.max(...perFrame.values());
}

describe('staggered system phases', () => {
	const GAME_PERIODS = [
		50, 50, 50,
		250, 250, 500,
		...Array.from({ length: 23 }, () => 1_000),
		...Array.from({ length: 5 }, () => 5_000),
	];

	it('runs every timestepped system in the same frame without staggering', () => {
		const world = new BaseWorld(registry);
		const systems = addSystems(world, GAME_PERIODS);

		step(world, 5_000);
		expect(peakRunsPerFrame(systems)).toBe(systems.length);
	});

	it('spreads related periods so few systems come due in the same frame', () => {
		const world = new BaseWorld(registry, { staggerSlotMs: SLOT_MS });
		const systems = addSystems(world, GAME_PERIODS);

		step(world, 10_000);
		// 3 per-frame systems plus at most 3 placed ones (33 runs/s across 16 slots, plus the rare 5s system).
		expect(peakRunsPerFrame(systems)).toBeLessThanOrEqual(6);
		for(const system of systems) {
			expect(system.runTimes.length).toBe(Math.round(10_000 / Math.max(system.deltaBetweenRuns, FRAME_MS)));
		}
	});

	it('keeps each system on its period and runs it at its phase', () => {
		const world = new BaseWorld(registry, { staggerSlotMs: SLOT_MS });
		const [first, second] = addSystems(world, [1_000, 1_000]);

		step(world, 3_000);
		expect(first.runTimes).toEqual([1_000, 2_000, 3_000]);
		expect(second.phase).toBe(SLOT_MS);
		expect(second.runTimes).toEqual([62.5, 1_062.5, 2_062.5]);
	});

	it('places the fastest systems first regardless of add order', () => {
		const world = new BaseWorld(registry, { staggerSlotMs: SLOT_MS });
		const [slow, fast] = addSystems(world, [1_000, 250]);

		expect(fast.phase).toBe(0);
		expect(slow.phase).toBe(SLOT_MS);
	});

	it('works around a configured phase', () => {
		const world = new BaseWorld(registry, { staggerSlotMs: SLOT_MS });
		const pinned = world.addSystem(new RunTimesSystem(world, { name: 'Pinned', deltaBetweenRuns: 1_000, phase: 0 }));
		const [placed] = addSystems(world, [1_000]);

		expect(pinned.phase).toBe(0);
		expect(placed.phase).toBe(SLOT_MS);
		expect(assignStaggeredPhases(world.systems, SLOT_MS).has(pinned)).toBe(false);
	});

	it('honours a configured phase without staggering', () => {
		const world = new BaseWorld(registry);
		const system = world.addSystem(new RunTimesSystem(world, { name: 'Pinned', deltaBetweenRuns: 1_000, phase: 250 }));

		step(world, 2_000);
		expect(system.runTimes).toEqual([250, 1_250]);
	});

	it('keeps the phase when a save loads at any game time', async () => {
		const world = new BaseWorld(registry, { staggerSlotMs: SLOT_MS });
		const [, second] = addSystems(world, [1_000, 1_000]);

		await world.load({ entities: [], gameTime: 12_250 });
		step(world, 1_000);
		expect(second.runTimes).toEqual([13_062.5]);
	});
});
