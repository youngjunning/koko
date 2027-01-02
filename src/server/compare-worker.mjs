import { readFileSync } from 'node:fs';
import { startWorker } from '../worker.mjs';

// A short-lived child of the local CLI. Labels, paths and the other channel's
// observations never enter the comparison protocol.
function compare(rows) {
  if (!Array.isArray(rows) || !rows.length) throw new Error('Missing checks');
  return rows.map(row => {
    if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'boolean' ||
        !(typeof row[1] === 'boolean' || row[1] === null)) throw new Error('Invalid check');
    return row[1] === null ? '?' : row[0] === row[1] ? '+' : '-';
  }).join('');
}

const { KOKO_TOKEN_FILE, KOKO_WORKER_ID, KOKO_SERVER } = process.env;
const stop = startWorker({
  server: KOKO_SERVER, workerId: KOKO_WORKER_ID, version: process.argv[2],
  credential: readFileSync(KOKO_TOKEN_FILE, 'utf8'), compare,
}, { info() {}, fail() { process.exit(1); } });
process.once('disconnect', stop);
if (!process.connected) stop();
