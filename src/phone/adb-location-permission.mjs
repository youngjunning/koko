import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const DEFAULT_TIMEOUT_MS = 10_000;
const LOCATION_PERMISSIONS = Object.freeze([
  'android.permission.ACCESS_FINE_LOCATION',
  'android.permission.ACCESS_COARSE_LOCATION',
]);

function outputText(value) {
  return Buffer.isBuffer(value) ? value.toString('utf8') : String(value ?? '');
}

function validatePackageName(value) {
  const packageName = value?.trim();
  if (!packageName || !/^[-A-Za-z0-9_.]+$/.test(packageName))
    throw new Error('Android package name is invalid.');
  return packageName;
}

function granted(permission, details) {
  return new RegExp(`${permission}: granted=true\\b`).test(details);
}

function appOpMode(permission, details) {
  const shortName = permission.split('.').at(-1).replace(/^ACCESS_/, '');
  const matches = [...details.matchAll(new RegExp(`${shortName}:\\s+([A-Za-z-]+)`, 'g'))];
  return matches.at(-1)?.[1] ?? 'unknown';
}

/**
 * Small host-side Android location permission preparer.
 * It is deliberately outside Phone Agent's model loop and never claims a
 * business page passed. Use it before a leased task, then capture the page
 * state separately.
 */
export function createAdbLocationPermissionHost(options = {}) {
  const adbPath = options.adbPath?.trim() || 'adb';
  const deviceId = options.deviceId?.trim();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!deviceId || !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120_000)
    throw new Error('ADB location permission host requires a deviceId and a valid timeoutMs.');

  const runAdb = options.runAdb || ((args, { binary = false } = {}) => exec(adbPath, ['-s', deviceId, ...args], {
    encoding: binary ? 'buffer' : 'utf8',
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    killSignal: 'SIGKILL',
  }));

  async function command(args) {
    return runAdb(args);
  }

  async function inspect(packageName) {
    const packagePath = await command(['shell', 'pm', 'path', packageName]);
    if (!outputText(packagePath.stdout).trim().startsWith('package:'))
      throw new Error(`Android package is not installed: ${packageName}`);
    const [details, appOps] = await Promise.all([
      command(['shell', 'dumpsys', 'package', packageName]),
      command(['shell', 'appops', 'get', packageName, 'android:fine_location', 'android:coarse_location']),
    ]);
    const detailText = outputText(details.stdout);
    const appOpsText = outputText(appOps.stdout);
    return {
      packageName,
      system: Object.fromEntries(LOCATION_PERMISSIONS.map(permission => [permission, granted(permission, detailText)])),
      appOps: Object.fromEntries(LOCATION_PERMISSIONS.map(permission => [permission, appOpMode(permission, appOpsText)])),
    };
  }

  async function grant(packageName) {
    for (const permission of LOCATION_PERMISSIONS)
      await command(['shell', 'pm', 'grant', packageName, permission]);
    await command(['shell', 'appops', 'set', packageName, 'android:fine_location', 'foreground']);
    await command(['shell', 'appops', 'set', packageName, 'android:coarse_location', 'foreground']);
  }

  return Object.freeze({
    id: `adb:${deviceId}`,
    async prepare(input = {}) {
      const packages = [...new Set((input.packages ?? []).map(validatePackageName))];
      if (!packages.length) throw new Error('At least one Android package is required.');
      const grantRequested = input.grant === true;
      const results = [];
      for (const packageName of packages) {
        if (grantRequested) await grant(packageName);
        results.push(await inspect(packageName));
      }
      return { deviceId, grantRequested, packages: results };
    },
  });
}
