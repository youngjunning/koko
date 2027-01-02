import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

function outputText(value) {
  return Buffer.isBuffer(value) ? value.toString('utf8') : String(value ?? '');
}

function unquote(value) {
  const text = value.trim();
  if (text.startsWith('"') && text.endsWith('"')) return text.slice(1, -1).replace(/\\"/g, '"');
  return text;
}

function normalized(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function matchesRequestedDevice(device, requestedDeviceId) {
  const requested = String(requestedDeviceId ?? '').trim();
  if (!requested) return false;
  const exactValues = [device.serial, device.product, device.name].filter(Boolean);
  if (exactValues.some(value => value === requested)) return true;
  const target = normalized(requested);
  return target && exactValues.some(value => normalized(value) === target);
}

/** Parse only USB device records from macOS ioreg output, without retaining unrelated descriptors. */
export function parseUsbHostDevices(value) {
  const devices = [];
  let current;
  for (const line of outputText(value).split(/\r?\n/)) {
    const node = line.match(/(?:\+-o|\|-o)\s+(.+?)\s+<class IOUSBHostDevice\b/);
    if (node) {
      current = { name: node[1].replace(/@[^@\s]+$/, '') };
      devices.push(current);
      continue;
    }
    if (!current) continue;
    const properties = [
      ['USB Product Name', 'product'],
      ['USB Vendor Name', 'vendor'],
      ['USB Serial Number', 'serial'],
      ['kUSBProductString', 'product'],
      ['kUSBVendorString', 'vendor'],
      ['kUSBSerialNumberString', 'serial'],
    ];
    for (const [property, field] of properties) {
      const match = line.match(new RegExp(`\\"${property}\\"\\s*=\\s*(.+)$`));
      if (match && !current[field]) current[field] = unquote(match[1]);
    }
  }
  return devices;
}

/**
 * Read-only macOS USB hardware probe. It deliberately reports hardware presence
 * separately from ADB enumeration and never changes USB or phone settings.
 */
export function createMacUsbHardwareProbe(options = {}) {
  const platform = options.platform ?? process.platform;
  const runIoreg = options.runIoreg || (() => exec('ioreg', ['-p', 'IOUSB', '-l'], {
    encoding: 'utf8', timeout: options.timeoutMs ?? 10_000, maxBuffer: 4 * 1024 * 1024,
    killSignal: 'SIGKILL',
  }));

  return Object.freeze({
    async inspect(requestedDeviceId) {
      if (platform !== 'darwin') return { supported: false, hardwareDetected: undefined };
      try {
        const result = await runIoreg();
        const devices = parseUsbHostDevices(result.stdout);
        const hardware = devices.find(device => matchesRequestedDevice(device, requestedDeviceId));
        return {
          supported: true,
          hardwareDetected: !!hardware,
          ...(hardware ? { hardware } : {}),
        };
      } catch (error) {
        return {
          supported: true,
          hardwareDetected: undefined,
          hardwareProbeError: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });
}
