import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { WebSocketServer } from 'ws';
import { renderStatus } from './status.mjs';
import { isNextAsset, redirectToStations, sendStations, serveStationsPage } from './stations.mjs';

function matches(value, expected) {
  const bytes = Buffer.from(value ?? '');
  return bytes.length === expected.length && timingSafeEqual(bytes, expected);
}

function credentials(config) {
  const { viewerToken, workers } = config ?? {};
  if (!workers || typeof workers !== 'object' || Array.isArray(workers) || !Object.keys(workers).length) {
    throw new Error('Configure at least one worker');
  }
  const validToken = token => typeof token === 'string' && /^[A-Za-z0-9._~+/-]{32,256}={0,2}$/.test(token);
  const tokens = [viewerToken, ...Object.values(workers)];
  if (!tokens.every(validToken) || new Set(tokens).size !== tokens.length) {
    throw new Error('Use distinct viewer and worker tokens of at least 32 characters');
  }
  const auth = new Map();
  for (const [id, token] of Object.entries(workers)) {
    if (!/^[a-zA-Z0-9._-]{1,80}$/.test(id)) throw new Error('Invalid worker ID');
    auth.set(id, Buffer.from('Bearer ' + token));
  }
  const viewer = Buffer.from('Basic ' + Buffer.from('viewer:' + viewerToken).toString('base64'));
  return { auth, viewer };
}

function parseMetrics(message) {
  const { cpu, memory, connectedDevices, activeSessions } = message.metrics ?? {};
  const validCount = connectedDevices === null || (Number.isSafeInteger(connectedDevices) && connectedDevices >= 0);
  const percent = value => Number.isInteger(value) && value >= 0 && value <= 100;
  if (message.type !== 'worker.heartbeat' || !Number.isSafeInteger(message.timestamp) ||
      !percent(cpu) || !percent(memory) || !validCount || activeSessions !== 0) throw new Error('Invalid heartbeat');
  return { cpu, memory, connectedDevices, activeSessions };
}

function validRegistration(message, compare) {
  const capabilities = message.capabilities;
  const allowedCapabilities = new Set(['compare.v1', 'phone-host.adb.v1']);
  const validCapabilities = Array.isArray(capabilities) && new Set(capabilities).size === capabilities.length &&
    capabilities.every(value => allowedCapabilities.has(value)) && (compare
      ? capabilities.includes('compare.v1')
      : !capabilities.includes('compare.v1'));
  return message.type === 'worker.register' && message.protocolVersion === '1.0' &&
    typeof message.workerVersion === 'string' && /^[a-zA-Z0-9.+-]{1,64}$/.test(message.workerVersion) &&
    message.capacity === 0 && validCapabilities;
}

export function createHub({ tls, config, heartbeatTimeout = 45_000, webHandler, compare = false }) {
  const { auth, viewer } = credentials(config);
  const stations = new Map(Array.from(auth.keys(), id => [id, {
    workerId: id, status: 'offline', workerVersion: null, capabilities: [], lastHeartbeat: null, metrics: null,
  }]));
  const connections = new Map();
  const snapshot = () => [...stations.values()];
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false });
  const server = createServer({ ...tls, minVersion: 'TLSv1.2' }, (req, res) => {
    const path = (req.url ?? '').split('?', 1)[0];
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.method !== 'GET') return res.writeHead(404).end();
    if (webHandler && isNextAsset(path)) return webHandler(req, res);
    if (!['/', '/stations', '/api/stations', '/api/workers'].includes(path) ||
        (path === '/api/workers' && req.url !== path)) return res.writeHead(404).end();
    if (!matches(req.headers.authorization, viewer)) {
      res.writeHead(401, {
        'WWW-Authenticate': 'Basic realm="Koko"',
        ...(path === '/api/stations' && { 'Content-Type': 'application/json; charset=utf-8' }),
      });
      return res.end(path === '/api/stations'
        ? JSON.stringify({ success: false, errorCode: 'UNAUTHORIZED', errorMessage: '请使用工位查看凭证登录。' })
        : undefined);
    }
    if (path === '/api/stations') return sendStations(res, snapshot());
    if (webHandler) {
      if (path === '/') return redirectToStations(res);
      if (path === '/stations') return serveStationsPage(req, res, webHandler);
    }
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
    const workers = snapshot();
    if (req.url === '/api/workers') {
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ workers }));
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Refresh: '10' }).end(renderStatus(workers));
  });

  // Only a local caller holding the hub object can start a comparison. There
  // is deliberately no corresponding HTTP method or viewer permission.
  const pending = new Map();
  async function check(workerId, rows, timeout = 10000) {
    const peer = connections.get(workerId);
    if (!compare || !peer || peer.readyState !== peer.OPEN || stations.get(workerId).status !== 'online') {
      throw new Error('Comparison worker unavailable');
    }
    if (pending.has(workerId)) throw new Error('Worker already assigned');
    const requestId = randomUUID();
    const payload = JSON.stringify({ type: 'compare.request', requestId, rows });
    if (Buffer.byteLength(payload) > 4096) throw new Error('Comparison exceeds WSS frame limit');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => peer.terminate(), timeout);
      pending.set(workerId, {
        peer,
        finish(message) {
          clearTimeout(timer);
          pending.delete(workerId);
          if (message?.requestId !== requestId || typeof message.result !== 'string' ||
              message.result.length !== rows.length || /[^+?-]/.test(message.result)) {
            reject(new Error('Comparison interrupted or invalid receipt'));
            peer.terminate();
          } else {
            resolve(message.result);
          }
        },
      });
      peer.send(payload, error => { if (error) peer.terminate(); });
    });
  }

  function accept(peer, id) {
    let registered = false;
    let timer = setTimeout(() => peer.terminate(), 10_000);
    const station = stations.get(id);
    peer.on('error', () => peer.terminate());
    peer.on('close', () => {
      clearTimeout(timer);
      const task = pending.get(id);
      if (task?.peer === peer) task.finish();
      if (connections.get(id) !== peer) return;
      connections.delete(id);
      station.status = 'offline';
      station.metrics = null;
    });
    peer.on('message', (data, binary) => {
      if (peer.readyState !== peer.OPEN) return;
      try {
        if (binary) throw new Error('Expected text');
        const message = JSON.parse(data.toString());
        if (message.workerId !== id) throw new Error('Worker ID mismatch');
        if (!registered) {
          if (!validRegistration(message, compare)) throw new Error('Invalid registration');
          // Replace the previous connection only after verifying the new registration.
          const previous = connections.get(id);
          connections.set(id, peer);
          previous?.terminate();
          registered = true;
          station.status = 'registered';
          station.workerVersion = message.workerVersion;
          station.capabilities = [...message.capabilities];
          station.metrics = null;
        } else {
          if (connections.get(id) !== peer) throw new Error('Stale connection');
          if (compare && message.type === 'compare.result') {
            const task = pending.get(id);
            if (task?.peer !== peer) throw new Error('No matching comparison');
            task.finish(message);
            return;
          }
          station.metrics = parseMetrics(message);
          station.lastHeartbeat = Date.now();
          station.status = 'online';
          server.emit('heartbeat', id);
        }
        clearTimeout(timer);
        timer = setTimeout(() => peer.terminate(), heartbeatTimeout);
      } catch {
        peer.terminate();
      }
    });
  }

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const reject = status => socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    if (req.url !== '/worker' || req.method !== 'GET') return reject('404 Not Found');
    if (req.headers.origin !== undefined) return reject('403 Forbidden');
    for (const [id, token] of auth) {
      if (matches(req.headers.authorization, token)) {
        return wss.handleUpgrade(req, socket, head, peer => accept(peer, id));
      }
    }
    reject('401 Unauthorized');
  });

  return {
    server, snapshot, ...(compare && { check }),
    close() {
      server.close();
      wss.close();
      for (const peer of wss.clients) peer.terminate();
      server.closeAllConnections();
    },
  };
}

export function startServer(env, webHandler) {
  const { KOKO_CONFIG_FILE, KOKO_TLS_CERT, KOKO_TLS_KEY } = env;
  if (!KOKO_CONFIG_FILE || !KOKO_TLS_CERT || !KOKO_TLS_KEY) {
    throw new Error('Set KOKO_CONFIG_FILE, KOKO_TLS_CERT and KOKO_TLS_KEY');
  }
  const host = env.KOKO_HOST?.trim() || '127.0.0.1';
  const port = Number(env.KOKO_PORT ?? 8443);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid KOKO_PORT');
  let config, tls;
  try {
    config = JSON.parse(readFileSync(KOKO_CONFIG_FILE, 'utf8'));
    tls = { cert: readFileSync(KOKO_TLS_CERT), key: readFileSync(KOKO_TLS_KEY) };
  } catch {
    throw new Error('Cannot read server configuration or TLS files');
  }
  const hub = createHub({ tls, config, webHandler });
  hub.server.on('error', error => {
    console.error('Server error:', error.code);
    process.exitCode = 1;
    hub.close();
  });
  hub.server.listen(port, host, () => console.log('HTTPS and WSS listening on port ' + hub.server.address().port));
  return hub.close;
}
