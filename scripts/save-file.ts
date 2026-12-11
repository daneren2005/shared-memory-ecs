import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import type { CompressedEntityDefinitions } from '../src/entity-compression.ts';

interface Save {
	entities: Array<string | Record<string, unknown>>
	entityDefinitions: CompressedEntityDefinitions
}

export function readSaveFromArgs(command: string) {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: { out: { type: 'string' } },
	});
	if(positionals.length !== 1) {
		fail(`Usage: npm run ${command} -- <save.json> [--out <output.json>]`);
	}

	const input = positionals[0];
	const save = JSON.parse(readFileSync(input, 'utf8')) as Save;
	if(!save || !Array.isArray(save.entities)) {
		fail(`${input} has no entities array`);
	}
	if(!save.entityDefinitions) {
		fail(`${input} has no entityDefinitions`);
	}
	return { save, output: typeof values.out === 'string' ? values.out : input };
}

export function writeSave(output: string, save: Save) {
	writeFileSync(output, JSON.stringify(save, null, '\t'));
}

export function fail(message: string): never {
	console.error(message);
	process.exit(1);
}
