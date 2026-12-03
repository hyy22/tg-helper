import { db, state } from '../src/lib/db';
const alive = Date.now() - state<number>('workerHeartbeat', 0) < 20000;
db().close();
process.exit(alive ? 0 : 1);
