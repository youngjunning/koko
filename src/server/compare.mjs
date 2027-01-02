import { fork } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createHub } from './index.mjs';
import { localTls } from './setup.mjs';

const channels = ['screen', 'tree'];
const sample = [
  { check: '早餐筛选已选中', expected: true, screen: true, tree: true },
  { check: '第一条房价含早餐', expected: true, screen: true, tree: true },
  { check: '第二条房价含早餐', expected: true, screen: false, tree: true },
];

export function validate(rows, previous) {
  if (!Array.isArray(rows) || !rows.length) throw new Error('Expected a nonempty array of checks');
  const names = new Set();
  for (const row of rows) {
    if (!row || typeof row.check !== 'string' || !row.check.trim() || names.has(row.check.trim()) ||
        typeof row.expected !== 'boolean' || Object.keys(row).length !== 4 ||
        !channels.every(key => typeof row[key] === 'boolean' || row[key] === null)) {
      throw new Error('Use unique check names, boolean expected and boolean or null screen/tree');
    }
    names.add(row.check.trim());
  }
  if (previous && (rows.length !== previous.length || previous.some((old, i) => {
    const row = rows[i];
    return row.check !== old.check || row.expected !== old.expected ||
      (old.decision !== 'review' && (row.screen !== old.screen || row.tree !== old.tree));
  }))) throw new Error('Only observations awaiting review may change');
}

function read(file) {
  try {
    return file ? JSON.parse(readFileSync(file, 'utf8')) : sample;
  } catch {
    throw new Error('Cannot read comparison JSON');
  }
}

const token = () => randomBytes(32).toString('hex');

async function runChecks(rows, version, signal) {
  const root = mkdtempSync(join(tmpdir(), 'koko-compare-'));
  const children = [];
  let hub;
  const failed = new AbortController();
  try {
    const workers = { screen: token(), tree: token() };
    hub = createHub({ tls: localTls(root), config: { workers, viewerToken: token() }, compare: true });
    hub.server.listen(0, '127.0.0.1');
    await once(hub.server, 'listening', { signal });
    const endpoint = 'wss://127.0.0.1:' + hub.server.address().port + '/worker';
    const startup = AbortSignal.any([signal, failed.signal, AbortSignal.timeout(15000)]);
    for (const id of channels) {
      const file = join(root, id);
      writeFileSync(file, workers[id], { mode: 0o600 });
      const child = fork(new URL('./compare-worker.mjs', import.meta.url), [version], {
        execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: { KOKO_SERVER: endpoint, KOKO_WORKER_ID: id, KOKO_TOKEN_FILE: file, NODE_EXTRA_CA_CERTS: join(root, 'cert.pem') },
      });
      children.push(child);
      child.on('error', () => failed.abort());
      child.once('exit', () => failed.abort());
    }
    while (!hub.snapshot().every(worker => worker.status === 'online')) {
      await once(hub.server, 'heartbeat', { signal: startup });
    }
    signal.addEventListener('abort', hub.close, { once: true });
    return await Promise.all(channels.map(key => hub.check(key, rows.map(row => [row.expected, row[key]]))));
  } finally {
    if (hub) signal.removeEventListener('abort', hub.close);
    for (const child of children) child.kill();
    hub?.close();
    rmSync(root, { recursive: true, force: true });
  }
}

export function summarize(rows, [screen, tree]) {
  // A well-shaped response can still belong to the wrong observations.
  for (const [lane, result] of [['screen', screen], ['tree', tree]]) {
    if (result.length !== rows.length || [...result].some((value, i) => {
      const actual = rows[i][lane];
      return value !== (actual === null ? '?' : actual === rows[i].expected ? '+' : '-');
    })) throw new Error('Receipt does not match observations');
  }
  const checks = rows.map((row, i) => {
    const decision = screen[i] === '+' && tree[i] === '+' ? 'pass'
      : screen[i] === '-' && tree[i] === '-' ? 'fail' : 'review';
    return { ...row, decision };
  });
  const decision = checks.some(row => row.decision === 'review') ? 'review'
    : checks.some(row => row.decision === 'fail') ? 'fail' : 'pass';
  const route = result => result.includes('?') ? 'review' : result.includes('-') ? 'fail' : 'pass';
  return { decision, routes: { screen: route(screen), tree: route(tree) }, checks };
}

export async function compareCommand(args, version) {
  const interactive = args[0] === '--review';
  if (interactive) args.shift();
  if (args.length > 1 || args[0]?.startsWith('-') || (interactive && !args[0])) {
    throw new Error('Usage: koko compare [checks.json] | koko compare --review checks.json');
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const task = randomUUID();
    let previous;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const rows = read(args[0]);
      validate(rows, previous);
      const receipts = await runChecks(rows, version, controller.signal);
      controller.signal.throwIfAborted();
      const result = summarize(rows, receipts);
      console.log(JSON.stringify({ task, attempt, ...result }));
      if (result.decision === 'pass') return 0;
      if (result.decision === 'fail') return 1;
      if (!interactive || attempt === 2) return 2;
      previous = result.checks;
      const prompt = createInterface({ input: process.stdin, signal: controller.signal });
      try {
        console.error('请核对原始证据，只更新待复核项的 screen 和 tree。保存后输入 run 重测一次，其他输入保留待复核。');
        const { value } = await prompt[Symbol.asyncIterator]().next();
        if (value?.trim() !== 'run') return 2;
      } finally {
        prompt.close();
      }
      controller.signal.throwIfAborted();
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
