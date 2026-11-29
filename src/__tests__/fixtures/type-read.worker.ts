import { createReadOnlyEntitySystemWorker } from '../../index';
import { typeReadUpdate } from './type-read-update';

// See damage.worker.ts for why `self` is passed explicitly.
// Read-only, so the tests cover its block, string and random reads.
createReadOnlyEntitySystemWorker(self, typeReadUpdate);
