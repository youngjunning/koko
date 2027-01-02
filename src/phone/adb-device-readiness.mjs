import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const DEFAULT_TIMEOUT_MS = 10_000;

function outputText(value) {
  return Buffer.isBuffer(value) ? value.toString('utf8') : String(value ?? '');
}

export function parseAdbDevices(value) {
  return outputText(value).split(/\r?\n/).slice(1).map(line => line.trim()).filter(Boolean).map(line => {
    const [deviceId, state, ...tokens] = line.split(/\s+/);
    const details = {};
    for (const token of tokens) {
      const separator = token.indexOf(':');
      if (separator > 0) details[token.slice(0, separator)] = token.slice(separator + 1);
    }
    return { deviceId, state, details };
  }).filter(entry => entry.deviceId && entry.state);
}

/**
 * Small host-side ADB discovery check. It reports the requested source without
 * selecting a fallback device or touching the device.
 */
export function createAdbDeviceReadiness(options = {}) {
  const adbPath = options.adbPath?.trim() || 'adb';
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120_000)
    throw new Error('ADB device readiness requires a valid timeoutMs.');
  const runAdb = options.runAdb || (() => exec(adbPath, ['devices', '-l'], {
    encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1024 * 1024, killSignal: 'SIGKILL',
  }));
  const hardwareProbe = options.hardwareProbe;

  async function inspectHardware(requestedDeviceId) {
    if (!hardwareProbe) return undefined;
    if (typeof hardwareProbe === 'function') return hardwareProbe(requestedDeviceId);
    if (typeof hardwareProbe.inspect === 'function') return hardwareProbe.inspect(requestedDeviceId);
    throw new Error('ADB device readiness hardwareProbe must be a function or expose inspect().');
  }

  return Object.freeze({
    async inspect(deviceId) {
      const requestedDeviceId = deviceId?.trim();
      if (!requestedDeviceId) throw new Error('ADB device readiness requires a deviceId.');
      const result = await runAdb();
      const devices = parseAdbDevices(result.stdout);
      const hardware = await inspectHardware(requestedDeviceId);
      const withHardware = value => hardware === undefined ? value : { ...value, hardware };
      const device = devices.find(entry => entry.deviceId === requestedDeviceId);
      if (!device) return withHardware({ status: 'device-unavailable', requestedDeviceId, devices });
      if (device.state !== 'device') return withHardware({ status: 'device-not-ready', requestedDeviceId, device, devices });
      return withHardware({ status: 'ready', requestedDeviceId, device, devices });
    },
    async requireReady(deviceId) {
      const readiness = await this.inspect(deviceId);
      if (readiness.status !== 'ready') {
        const error = new Error(`ADB requested device is ${readiness.status}: ${readiness.requestedDeviceId}`);
        error.code = readiness.status;
        error.readiness = readiness;
        throw error;
      }
      return readiness;
    },
  });
}
