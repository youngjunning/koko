import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';

const bin = fileURLToPath(new URL('../bin/koko.mjs', import.meta.url));
const run = promisify(execFile);

function ephemeralTls(t) {
  const directory = mkdtempSync(join(tmpdir(), 'koko-worker-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const key = join(directory, 'key.pem');
  const cert = join(directory, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', key, '-out', cert, '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1'],
  { stdio: 'ignore' });
  const tokenFile = join(directory, 'worker-token');
  writeFileSync(tokenFile, 'fixture-worker\n', { mode: 0o600 });
  return { options: { key: readFileSync(key), cert: readFileSync(cert) }, cert, tokenFile };
}

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `wss://127.0.0.1:${server.address().port}/fixture/ws`;
}

test('koko resolves its version and requires a secure endpoint at runtime', async () => {
  const result = await run(process.execPath, [bin, '--version']);
  assert.match(result.stdout.trim(), /^\d+\.\d+\.\d+/);
  await assert.rejects(run(process.execPath, [bin], {
    env: { ...process.env, KOKO_SERVER: 'ws://127.0.0.1', KOKO_WORKER_ID: 'test-worker' },
  }), error => error.code === 78 && error.stderr.includes('WSS URL'));
});

test('Worker authenticates, registers, reports zero capacity and reconnects', { timeout: 12_000 }, async t => {
  const tls = ephemeralTls(t);
  const server = createServer(tls.options);
  const wss = new WebSocketServer({ noServer: true });
  const requests = [];
  const messages = [];
  let reconnectObserved;
  const received = new Promise(resolve => { reconnectObserved = resolve; });
  server.on('upgrade', (req, socket, head) => {
    requests.push({ url: req.url, auth: req.headers.authorization });
    const current = requests.length;
    wss.handleUpgrade(req, socket, head, peer => {
      peer.on('message', data => {
        const message = JSON.parse(data.toString());
        messages.push(message);
        if (message.type === 'worker.heartbeat') {
          if (current === 1) peer.terminate();
          else reconnectObserved();
        }
      });
    });
  });
  t.after(() => {
    for (const peer of wss.clients) peer.terminate();
    wss.close();
  });
  const url = await listen(t, server);
  const worker = spawn(process.execPath, [bin], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NODE_EXTRA_CA_CERTS: tls.cert,
      KOKO_SERVER: url,
      KOKO_WORKER_ID: 'ubuntu-probe',
      KOKO_TOKEN_FILE: tls.tokenFile,
    },
  });
  t.after(() => worker.kill());
  const output = [];
  worker.stdout.setEncoding('utf8').on('data', chunk => output.push(chunk));
  worker.stderr.setEncoding('utf8').on('data', chunk => output.push(chunk));
  const exit = once(worker, 'exit');
  await Promise.race([received, exit.then(() => { throw new Error('Worker exited before reconnect'); })]);
  worker.kill('SIGTERM');
  assert.deepEqual(await exit, [0, null]);
  assert.deepEqual(requests, Array.from({ length: 2 }, () => ({
    url: '/fixture/ws', auth: 'Bearer fixture-worker',
  })));
  assert.deepEqual(messages.map(message => [message.type, message.workerId]), [
    ['worker.register', 'ubuntu-probe'], ['worker.heartbeat', 'ubuntu-probe'],
    ['worker.register', 'ubuntu-probe'], ['worker.heartbeat', 'ubuntu-probe'],
  ]);
  assert.equal(messages[0].capacity, 0);
  assert.deepEqual(messages[0].capabilities, []);
  assert.equal(messages[1].metrics.connectedDevices, 0);
  assert.doesNotMatch(output.join(''), /fixture-worker|127\.0\.0\.1/);
});

test('a 403 rejects the credential and lets the service supervisor stop retries', { timeout: 8_000 }, async t => {
  const tls = ephemeralTls(t);
  const server = createServer(tls.options);
  server.on('upgrade', (_request, socket) => {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });
  const url = await listen(t, server);
  await assert.rejects(run(process.execPath, [bin], {
    timeout: 5_000,
    env: {
      ...process.env,
      NODE_EXTRA_CA_CERTS: tls.cert,
      KOKO_SERVER: url,
      KOKO_WORKER_ID: 'ubuntu-probe',
      KOKO_TOKEN_FILE: tls.tokenFile,
    },
  }), error => error.code === 78 && error.stderr.includes('HTTP 403') &&
    !error.stderr.includes('fixture-worker'));
});

test('Worker requires trusted TLS even when the process inherits an insecure TLS setting', { timeout: 8_000 }, async t => {
  const tls = ephemeralTls(t);
  const server = createServer(tls.options);
  let upgrades = 0;
  server.on('upgrade', (_request, socket) => {
    upgrades++;
    socket.destroy();
  });
  const url = await listen(t, server);
  const worker = spawn(process.execPath, [bin], {
    stdio: ['ignore', 'pipe', 'ignore'],
    env: {
      ...process.env,
      NODE_EXTRA_CA_CERTS: '',
      NODE_TLS_REJECT_UNAUTHORIZED: '0',
      KOKO_SERVER: url,
      KOKO_WORKER_ID: 'ubuntu-probe',
      KOKO_TOKEN_FILE: tls.tokenFile,
    },
  });
  t.after(() => worker.kill());
  const exit = once(worker, 'exit');
  const [output] = await once(worker.stdout, 'data', { signal: AbortSignal.timeout(5_000) });
  worker.kill('SIGTERM');
  assert.deepEqual(await exit, [0, null]);
  assert.match(output.toString(), /WSS disconnected/);
  assert.equal(upgrades, 0);
});
