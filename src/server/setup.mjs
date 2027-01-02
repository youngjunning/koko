import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHub } from './index.mjs';
import { renderStatus } from './status.mjs';
import { isNextAsset, redirectToStations, sendStations, serveStationsPage } from './stations.mjs';

const host = '127.0.0.1';

export function initialize(directory) {
  // Never overwrite or silently rotate an existing installation.
  mkdirSync(directory, { mode: 0o700 });
  const write = (name, value) => writeFileSync(join(directory, name), value, { mode: 0o600, flag: 'wx' });
  const config = {
    viewerToken: randomBytes(32).toString('hex'),
    workers: { local: randomBytes(32).toString('hex') },
  };
  write('koko-config.json', JSON.stringify(config, null, 2) + '\n');
  write('worker-token', config.workers.local + '\n');
  return config;
}

export function localTls(root) {
  const key = join(root, 'key.pem');
  const cert = join(root, 'cert.pem');
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-keyout', key, '-out', cert, '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1'],
    { stdio: 'ignore' });
  } catch {
    throw new Error('Local preview requires OpenSSL with req -addext support');
  }
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

// The demo has its own temporary identity. No deployment credentials or device
// configuration are imported. The preview is only available on IPv4 loopback.
export async function demo(webHandler) {
  const root = mkdtempSync(join(tmpdir(), 'koko-demo-'));
  let hub, preview, worker, startup;
  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(startup);
    worker?.kill();
    preview?.close();
    preview?.closeAllConnections();
    hub?.close();
    rmSync(root, { recursive: true, force: true });
  }
  try {
    const config = initialize(join(root, 'config'));
    hub = createHub({ config, tls: localTls(root) });
    hub.server.listen(0, host);
    await once(hub.server, 'listening');
    preview = createServer((req, res) => {
      if (req.headers.host !== host + ':' + preview.address()?.port ||
          req.method !== 'GET' || req.headers['sec-fetch-site'] === 'cross-site') {
        return res.writeHead(404).end();
      }
      const path = (req.url ?? '').split('?', 1)[0];
      if (webHandler) {
        if (path === '/') return redirectToStations(res);
        if (path === '/api/stations') return sendStations(res, hub.snapshot());
        if (path === '/stations') return serveStationsPage(req, res, webHandler);
        if (isNextAsset(path)) return webHandler(req, res);
      }
      if (req.url !== '/' && req.url !== '/stations') return res.writeHead(404).end();
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Refresh: '10',
        'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" });
      res.end(renderStatus(hub.snapshot()));
    });
    preview.listen(0, host);
    await once(preview, 'listening');
    startup = setTimeout(() => {
      console.error('No local heartbeat received within 15 seconds');
      process.exitCode = 1;
      stop();
    }, 15_000);
    hub.server.once('heartbeat', () => {
      if (stopped) return;
      clearTimeout(startup);
      console.log('本机工位已上线。打开 http://' + host + ':' + preview.address().port + (webHandler ? '/stations' : '/') + ' 查看状态，按 Ctrl+C 退出。');
    });
    const bin = fileURLToPath(new URL('../../bin/koko.mjs', import.meta.url));
    worker = spawn(process.execPath, [bin, 'worker'], {
      stdio: ['ignore', 'ignore', 'inherit'],
      env: {
        NODE_EXTRA_CA_CERTS: join(root, 'cert.pem'),
        KOKO_SERVER: 'wss://' + host + ':' + hub.server.address().port + '/worker',
        KOKO_WORKER_ID: 'local',
        KOKO_TOKEN_FILE: join(root, 'config', 'worker-token'),
      },
    });
    worker.once('error', () => { process.exitCode = 1; stop(); });
    worker.once('exit', (code, signal) => {
      if (!stopped && signal !== 'SIGINT') process.exitCode = code || 1;
      stop();
    });
    return stop;
  } catch (error) {
    stop();
    throw error;
  }
}
