import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { get } from 'node:https';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { createHub } from '../src/server/index.mjs';
import { ephemeralTls } from './tls.mjs';

const bin = fileURLToPath(new URL('../bin/koko.mjs', import.meta.url));
const secret = () => randomBytes(32).toString('hex');
const config = { viewerToken: secret(), workers: { alpha: secret(), beta: secret() } };
const viewer = 'Basic ' + Buffer.from('viewer:' + config.viewerToken).toString('base64');
const bearer = 'Bearer ' + config.workers.alpha;
const registration = { type: 'worker.register', workerId: 'alpha', protocolVersion: '1.0',
  workerVersion: '0.1.0', capacity: 0, capabilities: [] };
const heartbeat = { type: 'worker.heartbeat', workerId: 'alpha', timestamp: 1,
  metrics: { cpu: 1, memory: 40, connectedDevices: 2, activeSessions: 0 } };

function client(port, ca) {
  function read(path = '/api/workers', authorization = viewer) {
    return new Promise((resolve, reject) => {
      get({ hostname: '127.0.0.1', port, ca, path, agent: false,
        headers: authorization ? { authorization } : {} }, res => {
        let body = '';
        res.setEncoding('utf8').on('data', chunk => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
        res.on('error', reject);
      }).on('error', reject);
    });
  }

  async function until(status) {
    for (let i = 0; i < 80; i++) {
      const { body } = await read();
      const [alpha, beta] = JSON.parse(body).workers;
      assert.equal(beta.status, 'offline');
      if (alpha.status === status) return alpha;
      await delay(25);
    }
    assert.fail('Expected state ' + status);
  }
  const url = 'wss://127.0.0.1:' + port + '/worker';
  const connect = (authorization = bearer, address = url) =>
    new WebSocket(address, { ca, headers: { authorization } });
  return { read, until, connect, url };
}

async function setup(t, heartbeatTimeout, webHandler) {
  const { options } = ephemeralTls(t);
  const hub = createHub({ tls: options, config, heartbeatTimeout, webHandler });
  t.after(hub.close);
  hub.server.listen(0, '127.0.0.1');
  await once(hub.server, 'listening');
  return client(hub.server.address().port, options.cert);
}

test('server rejects missing configuration and shared credentials', async () => {
  await assert.rejects(promisify(execFile)(process.execPath, [bin, 'server'], { env: {} }),
    error => error.code === 78 && error.stderr.includes('KOKO_CONFIG_FILE'));
  for (const workers of [{}, { a: config.viewerToken }, { a: 'short' },
    { a: config.workers.beta, b: config.workers.beta }, { '<img>': secret() }]) {
    assert.throws(() => createHub({ config: { ...config, workers } }));
  }
});

test('viewers and Workers have separate access, Worker identity is bound to its credential', { timeout: 10000 }, async t => {
  const { read, until, connect, url } = await setup(t);
  assert.equal((await read('/', '')).status, 401);
  assert.equal((await read('/api/workers', bearer)).status, 401);
  assert.equal((await read('/unknown')).status, 404);
  for (const [auth, address, status] of [[viewer, url, 401], [bearer, url + '?secret', 404]]) {
    const peer = connect(auth, address);
    await assert.rejects(once(peer, 'open'), new RegExp('response: ' + status));
  }
  for (const message of [heartbeat, { ...registration, workerId: 'beta' },
    { ...registration, workerVersion: '<img>' }, { ...registration, capacity: 1 }, 'bad json']) {
    const peer = connect();
    await once(peer, 'open');
    peer.send(typeof message === 'string' ? message : JSON.stringify(message));
    await once(peer, 'close');
    assert.equal((await until('offline')).lastHeartbeat, null);
  }
});

test('heartbeats use server time, disallow spoofing, and expire even if the socket remains open', { timeout: 10000 }, async t => {
  const { connect, read, until } = await setup(t, 700);
  const peer = connect();
  await once(peer, 'open');
  peer.send(JSON.stringify(registration));
  assert.equal((await until('registered')).metrics, null);
  const sent = Date.now();
  peer.send(JSON.stringify({ ...heartbeat, metrics: { ...heartbeat.metrics, serial: 'should-not-pass' } }));
  const online = await until('online');
  assert.deepEqual(online.metrics, heartbeat.metrics);
  assert.ok(online.lastHeartbeat >= sent);
  assert.ok(!(await read()).body.includes(config.workers.alpha));
  const next = connect();
  await once(next, 'open');
  const replaced = once(peer, 'close');
  next.send(JSON.stringify(registration));
  next.send(JSON.stringify(heartbeat));
  await replaced;
  await until('online');
  await once(next, 'close');
  assert.equal((await until('offline')).metrics, null);
  for (const invalid of [
    { ...heartbeat, workerId: 'beta' },
    { ...heartbeat, metrics: { ...heartbeat.metrics, cpu: 101 } },
    ...[undefined, -1, 1.5, '0'].map(connectedDevices => ({ ...heartbeat, metrics: { ...heartbeat.metrics, connectedDevices } })),
  ]) {
    const socket = connect();
    await once(socket, 'open');
    socket.send(JSON.stringify(registration));
    socket.send(JSON.stringify(invalid));
    await once(socket, 'close');
    await until('offline');
  }
});

test('CLI server and Worker run together over trusted WSS and serve a read-only status page', { timeout: 12000 }, async t => {
  const tls = ephemeralTls(t);
  const configFile = tls.tokenFile + '.json';
  writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
  writeFileSync(tls.tokenFile, config.workers.alpha);
  const server = spawn(process.execPath, [bin, 'server'], { env: {
    KOKO_CONFIG_FILE: configFile, KOKO_TLS_CERT: tls.cert, KOKO_TLS_KEY: tls.key, KOKO_PORT: '0',
  } });
  t.after(() => server.kill());
  const [line] = await once(server.stdout, 'data', { signal: AbortSignal.timeout(4000) });
  const { url, read, until } = client(Number(/port (\d+)/.exec(line)[1]), tls.options.cert);
  const worker = spawn(process.execPath, [bin, 'worker'], { env: {
    NODE_EXTRA_CA_CERTS: tls.cert, KOKO_SERVER: url, KOKO_WORKER_ID: 'alpha', KOKO_TOKEN_FILE: tls.tokenFile,
  } });
  t.after(() => worker.kill());
  const online = await until('online');
  assert.equal(online.metrics.connectedDevices, null);
  const page = await read('/');
  assert.equal(page.status, 200);
  assert.match(page.body, /alpha/);
  assert.match(page.body, /Android 连接数 <strong>—/);
  assert.match(page.body, /未上报/);
  assert.match(page.body, /在线/);
  assert.ok(!page.body.includes(config.viewerToken));
  const stopped = once(worker, 'exit');
  worker.kill('SIGTERM');
  await stopped;
  assert.equal((await until('offline')).metrics, null);
  const done = once(server, 'exit');
  server.kill('SIGTERM');
  assert.deepEqual(await done, [0, null]);
});

test('init creates distinct credentials and refuses to overwrite an installation', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'koko-init-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const init = () => promisify(execFile)(process.execPath, [bin, 'init'], { cwd });
  const result = await init();
  const read = () => JSON.parse(readFileSync(join(cwd, '.koko/koko-config.json')));
  const original = read();
  assert.equal(readFileSync(join(cwd, '.koko/worker-token'), 'utf8').trim(), original.workers.local);
  assert.notEqual(original.workers.local, original.viewerToken);
  assert.ok(!result.stdout.includes(original.viewerToken));
  await assert.rejects(init());
  assert.deepEqual(read(), original);
});

test('demo shows an actual heartbeat on loopback without inheriting deployment settings', { timeout: 10000 }, async t => {
  const child = spawn(process.execPath, [bin, 'demo'], {
    env: { ...process.env, KOKO_HOST: 'invalid', KOKO_SERVER: 'invalid', KOKO_WORKER_ID: 'ignored' },
  });
  t.after(() => child.kill());
  const [line] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(7000) });
  const url = /http:\/\/127\.0\.0\.1:\d+\//.exec(line)[0];
  const html = await (await fetch(url)).text();
  assert.match(html, /Koko Station/);
  assert.match(html, /class="online"/);
  assert.match(html, />local</);
  assert.doesNotMatch(html, /ignored/);
  assert.equal((await fetch(url + 'api/workers')).status, 404);
  const exit = once(child, 'exit');
  child.kill('SIGTERM');
  assert.deepEqual(await exit, [0, null]);
});


test('the Next.js console and aligned snapshot use viewer authorization', async t => {
  const rendered = [];
  const { read, connect, until } = await setup(t, 45_000, (req, res) => {
    rendered.push(req.url);
    res.end('Next stations');
  });
  assert.equal((await read('/stations', '')).status, 401);
  assert.equal((await read('/api/stations', bearer)).status, 401);
  assert.equal((await read('/', viewer)).status, 307);
  assert.equal((await read('/_next/static/../stations', '')).status, 404);
  assert.equal((await read('/stations?_rsc=page', viewer)).body, 'Next stations');
  assert.deepEqual(rendered, ['/stations?_rsc=page']);

  const peer = connect();
  await once(peer, 'open');
  peer.send(JSON.stringify(registration));
  peer.send(JSON.stringify(heartbeat));
  const station = await until('online');
  const { data } = JSON.parse((await read('/api/stations')).body);
  assert.equal(data.state, 'ready');
  assert.deepEqual(data.workers[0], {
    workerId: 'alpha', status: 'online', workerVersion: '0.1.0', capabilities: [],
    lastHeartbeat: station.lastHeartbeat, connectedDevices: 2,
  });
});

test('station API surfaces an explicitly advertised Phone Agent host capability', async t => {
  const { read, connect, until } = await setup(t, 45_000);
  const peer = connect();
  await once(peer, 'open');
  peer.send(JSON.stringify({ ...registration, capabilities: ['phone-host.adb.v1'] }));
  peer.send(JSON.stringify(heartbeat));
  await until('online');
  const { data } = JSON.parse((await read('/api/stations')).body);
  assert.deepEqual(data.workers[0].capabilities, ['phone-host.adb.v1']);
});
