import { createReadOnlyEntitySystemWorker } from '../../index';
import { randomUpdate } from './random-update';

// See damage.worker.ts for why `self` is passed explicitly.
// Read-only, so the tests cover its block, string and random reads.
createReadOnlyEntitySystemWorker(self, randomUpdate);
