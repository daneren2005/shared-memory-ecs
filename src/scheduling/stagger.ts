import type { ComponentMap } from '../component-definition';
import type System from '../systems/system';

// Bounds the load timeline when periods share no small common multiple; beyond it placement is approximate.
const MAX_TIMELINE_SLOTS = 10_000;

function gcd(a: number, b: number): number {
	return b === 0 ? a : gcd(b, a % b);
}

// Picks a phase for every timestepped system without a configured one, so systems with related periods
// (250ms, 1s, 5s...) don't all come due in the same slot. Fastest systems are placed first since they constrain the most.
export function assignStaggeredPhases<C extends ComponentMap>(systems: ReadonlyArray<System<C>>, slotMs: number): Map<System<C>, number> {
	const placed = systems.map(system => ({ system, slots: Math.round(system.deltaBetweenRuns / slotMs) }))
		.filter(entry => entry.slots > 1);
	let timelineSlots = 1;
	for(const { slots } of placed) {
		const next = timelineSlots / gcd(timelineSlots, slots) * slots;
		if(next > MAX_TIMELINE_SLOTS) {
			timelineSlots = Math.max(timelineSlots, slots);
			break;
		}
		timelineSlots = next;
	}

	const load = Array.from({ length: timelineSlots }, () => 0);
	const occupy = (offset: number, slots: number) => {
		for(let i = offset; i < timelineSlots; i += slots) {
			load[i]++;
		}
	};
	const phases = new Map<System<C>, number>();
	for(const { system, slots } of placed) {
		if(system.configuredPhase !== undefined) {
			const offset = Math.round(system.configuredPhase / system.deltaBetweenRuns * slots);
			occupy((offset % slots + slots) % slots, slots);
		}
	}

	const auto = placed.filter(entry => entry.system.configuredPhase === undefined).sort((a, b) => a.slots - b.slots);
	for(const { system, slots } of auto) {
		let bestOffset = 0;
		let bestPeak = Infinity;
		let bestTotal = Infinity;
		for(let offset = 0; offset < slots; offset++) {
			let peak = 0;
			let total = 0;
			for(let i = offset; i < timelineSlots; i += slots) {
				peak = Math.max(peak, load[i]);
				total += load[i];
			}
			if(peak < bestPeak || (peak === bestPeak && total < bestTotal)) {
				bestOffset = offset;
				bestPeak = peak;
				bestTotal = total;
			}
		}
		occupy(bestOffset, slots);
		phases.set(system, bestOffset * system.deltaBetweenRuns / slots);
	}

	return phases;
}
