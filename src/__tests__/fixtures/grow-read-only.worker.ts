import { createReadOnlyEntitySystemWorker } from '../../worker';
import { growUpdate } from './grow-update';

// growUpdate on the read-only memory, which gives the update no allocator.
createReadOnlyEntitySystemWorker(self, growUpdate);
