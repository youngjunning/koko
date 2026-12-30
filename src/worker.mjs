import { randomBytes } from 'node:crypto';
import { cpus, freemem, totalmem } from 'node:os';
import WebSocket from 'ws';

const HEARTBEAT_INTERVAL_MS = 15_000;
const INITIAL_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;

function cpuUsage() {
  let idle = 0;
  let total = 0;
  for (const { times } of cpus()) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total };
}

export function startWorker({ server, workerId, credential, version }, { info, fail }) {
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
    });
    currentSocket = socket;
    let heartbeat;
    let pendingPing;

    function sendHeartbeat() {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (pendingPing) {
        socket.terminate();
        return;
      }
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
        metrics: { cpu, memory, connectedDevices: 0, activeSessions: 0 },
      }));
      pendingPing = randomBytes(8);
      socket.ping(pendingPing);
    }

    socket.on('open', () => {
      socket.send(JSON.stringify({
        type: 'worker.register',
        protocolVersion: '1.0',
        workerId,
        workerVersion: version,
        capacity: 0,
        capabilities: [],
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
