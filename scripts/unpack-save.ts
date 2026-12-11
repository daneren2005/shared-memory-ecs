import { decompressEntities } from '../src/entity-compression.ts';
import { readSaveFromArgs, writeSave } from './save-file.ts';

const { save, output } = readSaveFromArgs('unpack-save');
const packed = save.entities.filter(entity => typeof entity === 'string').length;
save.entities = decompressEntities<Record<string, unknown>>(save.entities, save.entityDefinitions);

writeSave(output, save);
console.warn(`Unpacked ${packed} of ${save.entities.length} entities -> ${output}`);
