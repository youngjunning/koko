import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpus, freemem, totalmem } from 'node:os';
import { promisify } from 'node:util';
import WebSocket from 'ws';

const run = promisify(execFile);
const HEARTBEAT_INTERVAL_MS = 15_000;
const INITIAL_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
const ADB_TIMEOUT_MS = 2_000;
const SUPPORTED_CAPABILITIES = new Set(['compare.v1', 'phone-host.adb.v1']);

function cpuUsage() {
  let idle = 0;
  let total = 0;
  for (const { times } of cpus()) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total };
}

async function countAndroidDevices(adbPath) {
  if (!adbPath) return null;

  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => {
    const key = name.toUpperCase();
    return !key.startsWith('KOKO_') && key !== 'CREDENTIALS_DIRECTORY';
  }));
  try {
    const { stdout } = await run(adbPath, ['devices'], {
      env,
      timeout: ADB_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
      killSignal: 'SIGKILL',
    });
    const [header, ...rows] = stdout.trim().split(/\r?\n/);
    if (header.trim() !== 'List of devices attached') return null;
    let count = 0;
    for (const row of rows) {
      if (/^\S+\s+device\s*$/.test(row)) count++;
      else if (!/^\S+\s+(?:offline|unauthorized|authorizing|connecting|bootloader|recovery|sideload|rescue|host|no permissions\b.*)\s*$/.test(row)) return null;
    }
    return count;
  } catch {
    return null;
  }
}

export function startWorker({ server, workerId, credential, version, adbPath, compare, capabilities = [] }, { info, fail }) {
  if (!Array.isArray(capabilities) || capabilities.some(value => !SUPPORTED_CAPABILITIES.has(value)) ||
      new Set(capabilities).size !== capabilities.length || (compare && capabilities.includes('compare.v1'))) {
    throw new Error('Invalid Worker capabilities');
  }
  const advertisedCapabilities = Object.freeze([...(compare ? ['compare.v1'] : []), ...capabilities]);
  let stopped = false;
  let currentSocket;
  let retry;
  let retryDelay = INITIAL_RETRY_MS;
  let previousCpu = cpuUsage();

  function stop() {
    stopped = true;
    clearTimeout(retry);
    currentSocket?.terminate();
  }

  function connect() {
    const socket = new WebSocket(server, {
      headers: { Authorization: `Bearer ${credential}` },
      handshakeTimeout: 10_000,
      perMessageDeflate: false,
      rejectUnauthorized: true,
      ...(compare && { maxPayload: 4096 }),
    });
    currentSocket = socket;
    let heartbeat;
    let pendingPing;

    async function sendHeartbeat() {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (pendingPing) {
        socket.terminate();
        return;
      }
      const connectedDevices = await countAndroidDevices(adbPath);
      if (stopped || socket.readyState !== WebSocket.OPEN) return;

      const currentCpu = cpuUsage();
      const elapsed = currentCpu.total - previousCpu.total;
      const idle = currentCpu.idle - previousCpu.idle;
      previousCpu = currentCpu;
      const cpu = elapsed > 0 ? Math.max(0, Math.min(100, Math.round(100 * (elapsed - idle) / elapsed))) : 0;
      const memoryTotal = totalmem();
      const memory = Math.round(100 * (memoryTotal - freemem()) / memoryTotal);
      socket.send(JSON.stringify({
        type: 'worker.heartbeat',
        workerId,
        timestamp: Date.now(),
        metrics: { cpu, memory, connectedDevices, activeSessions: 0 },
      }));
      pendingPing = randomBytes(8);
      socket.ping(pendingPing);
    }

    if (compare) socket.on('message', (data, binary) => {
      try {
        const message = JSON.parse(data.toString());
        if (binary || message.type !== 'compare.request' || typeof message.requestId !== 'string') {
          throw new Error('Invalid comparison');
        }
        socket.send(JSON.stringify({
          type: 'compare.result', workerId, requestId: message.requestId, result: compare(message.rows),
        }));
      } catch {
        socket.terminate();
      }
    });
    socket.on('open', () => {
      socket.send(JSON.stringify({
        type: 'worker.register',
        protocolVersion: '1.0',
        workerId,
        workerVersion: version,
        capacity: 0,
        capabilities: advertisedCapabilities,
      }));
      info('WSS connected. Worker registration sent.');
      sendHeartbeat();
      heartbeat = setInterval(sendHeartbeat, HEARTBEAT_INTERVAL_MS);
    });
    socket.on('pong', data => {
      if (pendingPing && data.equals(pendingPing)) {
        pendingPing = undefined;
        retryDelay = INITIAL_RETRY_MS;
      }
    });
    socket.on('unexpected-response', (_request, response) => {
      const { statusCode } = response;
      response.destroy();
      if (statusCode === 401 || statusCode === 403) {
        stop();
        fail(`Worker registration endpoint rejected authentication (HTTP ${statusCode})`);
      } else {
        info(`WSS handshake received HTTP ${statusCode}`);
        socket.terminate();
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      clearInterval(heartbeat);
      currentSocket = undefined;
      if (stopped) return;
      info(`WSS disconnected. Reconnecting in ${retryDelay} ms.`);
      retry = setTimeout(connect, retryDelay);
      retryDelay = Math.min(retryDelay * 2, MAX_RETRY_MS);
    });
  }

  connect();
  return stop;
}
