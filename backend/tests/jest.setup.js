const os = require('os');
const path = require('path');

if (!process.env.DATABASE_PATH) {
  const workerId = process.env.JEST_WORKER_ID || String(process.pid);
  process.env.DATABASE_PATH = path.join(os.tmpdir(), `pathwise-jest-worker-${workerId}.db`);
}
