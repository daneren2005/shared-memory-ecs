import { createReadOnlyEntitySystemWorker } from '../../index';
import { damageUpdate } from './damage-update';

// `self` is passed explicitly so this works under @vitest/web-worker, which injects it as a module local.
// Read-only, so the tests cover its block, string and random reads.
createReadOnlyEntitySystemWorker(self, damageUpdate);
