import { type CompressedEntityDefinition, EntityCompressor, decompressEntities } from '../src/entity-compression.ts';
import { fail, readSaveFromArgs, writeSave } from './save-file.ts';

const { save, output } = readSaveFromArgs('pack-save');

// A save only bundles the definitions it used, so keys are sparse; placeholders keep each definition at its saved key.
const definitions: CompressedEntityDefinition[] = [];
let nextKey = 0;
const keys = Object.keys(save.entityDefinitions).map(Number).sort((a, b) => a - b);
for(const key of keys) {
	if(key < nextKey) {
		fail(`entityDefinitions overlap at key ${key}`);
	}
	for(; nextKey < key; nextKey++) {
		// No real entity has this type, so placeholders are never used or bundled.
		definitions.push({ type: `${String.fromCharCode(0)}unused-${nextKey}`, properties: [] });
	}
	const definition = save.entityDefinitions[key];
	definitions.push(definition);
	nextKey += definition.types?.length ?? 1;
}

const compressor = new EntityCompressor(definitions);
// Decompress first so an already partly packed save round-trips.
const expanded = decompressEntities<Record<string, unknown>>(save.entities, save.entityDefinitions);
save.entities = expanded.map(config => compressor.compress(config));
save.entityDefinitions = compressor.entityDefinitions;

writeSave(output, save);
const packed = save.entities.filter(entity => typeof entity === 'string').length;
console.warn(`Packed ${packed} of ${save.entities.length} entities -> ${output}`);
