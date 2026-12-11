import { EventEmitter } from 'eventemitter3';
import type BaseWorld from './world';
import type { ComponentDefinitionMap, ComponentMap } from './component-definition';
import type System from './systems/system';
import type { EntityWorkBatch } from './systems/workers/entity-system-worker-message';

export const DEFAULT_TICKS_BETWEEN_UPDATES = 1_000;

export interface TimingStats {
	avg: number
	min: number
	max: number
	samples: number
}

// Busy time divided by wall-clock time, so 1 is one core fully used and 0.002 is 0.2% of a core.
export interface SystemLoad {
	run: number
	events: number
}

export interface WorldLoad {
	update: number
	workers: number
	events: number
}

export interface SystemTimingStats {
	name: string
	run: TimingStats
	events: TimingStats
	load: SystemLoad
}

export interface PerformanceStats {
	update: TimingStats
	systems: Array<SystemTimingStats>
	events: TimingStats
	load: WorldLoad
}

export interface PerformanceTimingOptions {
	ticksBetweenUpdates?: number
	autoUpdate?: boolean
}

interface SystemTiming {
	run: Array<number>
	events: Array<number>
	pendingRun: number
	pendingEvents: number
	// -1 when no run is being dispatched.
	eventStart: number
	// Last completed figures, held so a system that runs less often than the window doesn't read as zero between runs.
	lastRun: TimingStats
	lastEvents: TimingStats
	lastSampleTick: number
	// Busy time since `busySince` on the unpaused wall clock; closed into `load` at the first flush after a run lands.
	busyRun: number
	busyEvents: number
	busySince: number
	ranSinceFlush: boolean
	load: SystemLoad
	onRunFinished: (runTime: number, batch?: Pick<EntityWorkBatch, 'first' | 'last'>) => void
	onEventsFinished: (runTime: number, batch?: Pick<EntityWorkBatch, 'first' | 'last'>) => void
}

const EMPTY_TIMING: TimingStats = { avg: 0, min: 0, max: 0, samples: 0 };
const EMPTY_LOAD: SystemLoad = { run: 0, events: 0 };
const EMPTY_WORLD_LOAD: WorldLoad = { update: 0, workers: 0, events: 0 };

// An empty window reads as zeroes (not an infinite min) so a snapshot is always safe to render.
function summarize(samples: Array<number>): TimingStats {
	if(!samples.length) {
		return { ...EMPTY_TIMING };
	}

	let total = 0;
	let min = Infinity;
	let max = 0;
	for(let sample of samples) {
		total += sample;
		if(sample < min) {
			min = sample;
		}
		if(sample > max) {
			max = sample;
		}
	}

	return {
		avg: total / samples.length,
		min,
		max,
		samples: samples.length,
	};
}

// Watches a world and reports what it costs to run, driven off events the world emits. Emits `stats-updated`
// every `ticksBetweenUpdates`; paused frames are skipped.
export default class PerformanceTiming<C extends ComponentMap = ComponentMap> extends EventEmitter {
	world: BaseWorld<ComponentDefinitionMap, C>;
	ticksBetweenUpdates: number;
	stats: PerformanceStats = {
		update: { ...EMPTY_TIMING },
		systems: [],
		events: { ...EMPTY_TIMING },
		load: { ...EMPTY_WORLD_LOAD },
	};

	private readonly autoUpdate: boolean;
	private ticks = 0;
	private totalTicks = 0;
	private updateStart = 0;
	private updateTimes: Array<number> = [];
	// Wall time summed over gaps between consecutive unpaused updates, so time spent paused isn't counted as idle.
	private activeWall = 0;
	private windowStartWall = 0;
	private lastFrameEnd = -1;
	private systemTimings = new Map<string, SystemTiming>();
	private destroyed = false;

	constructor(world: BaseWorld<ComponentDefinitionMap, C>, options: PerformanceTimingOptions = {}) {
		super();

		this.world = world;
		this.autoUpdate = options.autoUpdate ?? true;
		this.ticksBetweenUpdates = options.ticksBetweenUpdates ?? DEFAULT_TICKS_BETWEEN_UPDATES;

		world.on('update-started', this.onUpdateStarted);
		world.on('update-finished', this.onUpdateFinished);
		world.on('system-added', this.onSystemAdded);
		world.on('system-removed', this.onSystemRemoved);
		world.systems.forEach(system => this.trackSystem(system));
	}

	getSystemStats(name: string): SystemTimingStats | undefined {
		return this.stats.systems.find(system => system.name === name);
	}

	reset() {
		this.ticks = 0;
		this.updateTimes = [];
		this.windowStartWall = this.activeWall;
		this.systemTimings.forEach(timing => {
			timing.run = [];
			timing.events = [];
			timing.lastRun = { ...EMPTY_TIMING };
			timing.lastEvents = { ...EMPTY_TIMING };
			timing.eventStart = -1;
			timing.pendingRun = 0;
			timing.pendingEvents = 0;
			timing.busyRun = 0;
			timing.busyEvents = 0;
			timing.busySince = this.activeWall;
			timing.ranSinceFlush = false;
			timing.load = { ...EMPTY_LOAD };
		});
		this.stats = {
			update: { ...EMPTY_TIMING },
			systems: [],
			events: { ...EMPTY_TIMING },
			load: { ...EMPTY_WORLD_LOAD },
		};
	}

	destroy() {
		if(this.destroyed) {
			return;
		}
		this.destroyed = true;

		this.world.off('update-started', this.onUpdateStarted);
		this.world.off('update-finished', this.onUpdateFinished);
		this.world.off('system-added', this.onSystemAdded);
		this.world.off('system-removed', this.onSystemRemoved);
		Array.from(this.systemTimings.keys()).forEach(name => this.untrackSystem(name));
		this.removeAllListeners();
	}

	private onUpdateStarted = () => {
		this.updateStart = performance.now();
	};

	private onUpdateFinished = (elapsedTime: number) => {
		if(this.world.paused) {
			this.lastFrameEnd = -1;
			return;
		}

		const now = performance.now();
		this.updateTimes.push(now - this.updateStart);
		if(this.lastFrameEnd >= 0) {
			this.activeWall += now - this.lastFrameEnd;
		}
		this.lastFrameEnd = now;

		this.ticks += elapsedTime;
		this.totalTicks += elapsedTime;
		if(this.autoUpdate && this.ticks >= this.ticksBetweenUpdates) {
			this.flush();
		}
	};

	private onSystemAdded = (system: System<C>) => {
		this.trackSystem(system);
	};

	private onSystemRemoved = (system: System<C>) => {
		this.untrackSystem(system.name);
	};

	// The gap between `-worker-finished` (before events dispatch) and `-worker-events-finished` (after) is what
	// that run cost this thread. Both fire for the main-thread fallback too.
	private trackSystem(system: System<C>) {
		if(this.systemTimings.has(system.name)) {
			return;
		}

		const timing: SystemTiming = {
			run: [],
			events: [],
			eventStart: -1,
			lastRun: { ...EMPTY_TIMING },
			lastEvents: { ...EMPTY_TIMING },
			lastSampleTick: 0,
			pendingRun: 0,
			pendingEvents: 0,
			busyRun: 0,
			busyEvents: 0,
			busySince: this.activeWall,
			ranSinceFlush: false,
			load: { ...EMPTY_LOAD },
			onRunFinished: (runTime, batch) => {
				if(!batch || batch.first) {
					timing.pendingRun = 0;
					timing.pendingEvents = 0;
				}
				timing.pendingRun += runTime;
				timing.busyRun += runTime;
				timing.ranSinceFlush = true;
				if(!batch || batch.last) {
					timing.run.push(timing.pendingRun);
					timing.pendingRun = 0;
					timing.lastSampleTick = this.totalTicks;
				}
				timing.eventStart = performance.now();
			},
			onEventsFinished: (_runTime, batch) => {
				if(timing.eventStart < 0) {
					return;
				}

				const eventTime = performance.now() - timing.eventStart;
				timing.pendingEvents += eventTime;
				timing.busyEvents += eventTime;
				if(!batch || batch.last) {
					timing.events.push(timing.pendingEvents);
					timing.pendingEvents = 0;
				}
				timing.eventStart = -1;
			},
		};

		this.world.on(`system-${system.name}-worker-finished`, timing.onRunFinished);
		this.world.on(`system-${system.name}-worker-events-finished`, timing.onEventsFinished);
		this.systemTimings.set(system.name, timing);
	}

	private untrackSystem(name: string) {
		const timing = this.systemTimings.get(name);
		if(!timing) {
			return;
		}

		this.world.off(`system-${name}-worker-finished`, timing.onRunFinished);
		this.world.off(`system-${name}-worker-events-finished`, timing.onEventsFinished);
		this.systemTimings.delete(name);
	}

	flush(): PerformanceStats {
		if(this.destroyed) {
			return this.stats;
		}

		const systems = this.world.systems.map(system => {
			const timing = this.systemTimings.get(system.name);
			if(!timing) {
				return { name: system.name, run: { ...EMPTY_TIMING }, events: { ...EMPTY_TIMING }, load: { ...EMPTY_LOAD } };
			}

			if(timing.run.length) {
				timing.lastRun = summarize(timing.run);
			}
			if(timing.events.length) {
				timing.lastEvents = summarize(timing.events);
			}
			// Spanning back to the previous run spreads a slow system's cost over its whole interval, not one window.
			const busyWall = this.activeWall - timing.busySince;
			if(timing.ranSinceFlush && busyWall > 0) {
				timing.load = { run: timing.busyRun / busyWall, events: timing.busyEvents / busyWall };
				timing.busyRun = 0;
				timing.busyEvents = 0;
				timing.busySince = this.activeWall;
				timing.ranSinceFlush = false;
			}
			// Two missed intervals means the system stopped running rather than is between runs.
			const holdTicks = 2 * Math.max(system.deltaBetweenRuns, this.ticksBetweenUpdates);
			if(this.totalTicks - timing.lastSampleTick > holdTicks) {
				timing.lastRun = { ...EMPTY_TIMING };
				timing.lastEvents = { ...EMPTY_TIMING };
				timing.load = { ...EMPTY_LOAD };
			}

			return {
				name: system.name,
				run: { ...timing.lastRun },
				events: { ...timing.lastEvents },
				load: { ...timing.load },
			};
		});

		const events: TimingStats = { ...EMPTY_TIMING };
		systems.forEach(system => {
			events.avg += system.events.avg;
			events.min += system.events.min;
			events.max += system.events.max;
			events.samples += system.events.samples;
		});

		const windowWall = this.activeWall - this.windowStartWall;
		const load: WorldLoad = {
			update: windowWall > 0 ? this.updateTimes.reduce((total, time) => total + time, 0) / windowWall : 0,
			workers: 0,
			events: 0,
		};
		systems.forEach(system => {
			load.workers += system.load.run;
			load.events += system.load.events;
		});

		this.stats = {
			update: summarize(this.updateTimes),
			systems,
			events,
			load,
		};

		this.ticks = 0;
		this.updateTimes = [];
		this.windowStartWall = this.activeWall;
		this.systemTimings.forEach(timing => {
			timing.run = [];
			timing.events = [];
		});

		this.emit('stats-updated', this.stats);
		return this.stats;
	}
}
