import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createVisualPhoneRuntime } from '@joyally/agent-phone';
import { createAdbPhoneProvider } from '../src/phone/adb-phone-provider.mjs';
import { createAdbVisualPhoneProvider } from '../src/phone/adb-visual-phone-provider.mjs';
import { createAdbLocationPermissionHost } from '../src/phone/adb-location-permission.mjs';
import { createAdbDeviceReadiness } from '../src/phone/adb-device-readiness.mjs';
import { createMacUsbHardwareProbe } from '../src/phone/usb-hardware-probe.mjs';
import { packageNameFromHierarchy, phoneEvidenceSource, resolvePhoneDeviceKind } from '../src/phone/evidence.mjs';

const deviceId = process.env.KOKO_PHONE_DEVICE?.trim();
const appId = process.env.KOKO_PHONE_APP?.trim();
if (!deviceId || !appId) throw new Error('Set KOKO_PHONE_DEVICE and KOKO_PHONE_APP for a visual phone smoke.');

const adbPath = process.env.KOKO_ADB_PATH?.trim() || 'adb';
const readiness = await createAdbDeviceReadiness({ adbPath, hardwareProbe: createMacUsbHardwareProbe() }).requireReady(deviceId);
const deviceKind = resolvePhoneDeviceKind(process.env.KOKO_PHONE_DEVICE_KIND);
const initialWaitMs = Number(process.env.KOKO_PHONE_INITIAL_WAIT_MS?.trim() || 2000);
if (!Number.isInteger(initialWaitMs) || initialWaitMs < 0 || initialWaitMs > 3000)
  throw new Error('KOKO_PHONE_INITIAL_WAIT_MS must be an integer between 0 and 3000.');
const lease = {
  leaseId: process.env.KOKO_PHONE_LEASE_ID?.trim() || `visual-live-${deviceId}`,
  deviceId,
  providerId: `adb:${deviceId}`,
};
const outputDir = process.env.KOKO_PHONE_OUTPUT_DIR?.trim();
const checkLocation = process.env.KOKO_PHONE_CHECK_LOCATION === 'true';
const grantLocation = process.env.KOKO_PHONE_GRANT_LOCATION === 'true';
const locationHost = checkLocation ? createAdbLocationPermissionHost({ deviceId, adbPath }) : undefined;
const locationPermission = checkLocation
  ? await locationHost.prepare({ packages: [appId], grant: grantLocation })
  : undefined;
let operations = [];
if (process.env.KOKO_PHONE_VISUAL_OPS?.trim()) {
  try { operations = JSON.parse(process.env.KOKO_PHONE_VISUAL_OPS); }
  catch { throw new Error('KOKO_PHONE_VISUAL_OPS must be a JSON array.'); }
}
if (!Array.isArray(operations)) throw new Error('KOKO_PHONE_VISUAL_OPS must be a JSON array.');

const host = createAdbPhoneProvider({
  deviceId,
  adbPath,
  screenrecordFallback: process.env.KOKO_PHONE_SCREENRECORD === '1',
  screenrecordFirst: process.env.KOKO_PHONE_SCREENRECORD_FIRST === '1',
  screencapBase64First: process.env.KOKO_PHONE_SCREENCAP_BASE64 === '1',
  ffmpegPath: process.env.KOKO_FFMPEG_PATH,
});
const context = { lease, step: 0 };
await host.openApp({ appId }, context);
const foreground = await host.snapshot({}, context);
const packageName = packageNameFromHierarchy(foreground.hierarchy);
const visualProvider = await createAdbVisualPhoneProvider({
  deviceId,
  adbPath,
  lease,
  screenrecordFallback: process.env.KOKO_PHONE_SCREENRECORD === '1',
  screenrecordFirst: process.env.KOKO_PHONE_SCREENRECORD_FIRST === '1',
  screencapBase64First: process.env.KOKO_PHONE_SCREENCAP_BASE64 === '1',
  ffmpegPath: process.env.KOKO_FFMPEG_PATH,
});
const runtime = createVisualPhoneRuntime({ provider: visualProvider });
if (outputDir) await mkdir(outputDir, { recursive: true });

if (initialWaitMs > 0) await runtime.execute({ action: 'wait', ms: initialWaitMs });

async function capture(label) {
  const screenshot = await runtime.observe();
  const bytes = Buffer.from(screenshot.dataUrl.split(',', 2)[1], 'base64');
  let path;
  if (outputDir) {
    path = join(outputDir, `${label}.png`);
    await writeFile(path, bytes);
  }
  return {
    label,
    mimeType: screenshot.mimeType,
    width: screenshot.width,
    height: screenshot.height,
    bytes: bytes.length,
    ...(path ? { path } : {}),
  };
}

const captures = [await capture('before')];
for (const operation of operations) {
  await runtime.execute(operation);
  captures.push(await capture(`after-${captures.length}`));
}

console.log(JSON.stringify({
  evidence: {
    deviceKind,
    source: phoneEvidenceSource(deviceKind),
    businessAssertion: 'host-required',
  },
  provider: visualProvider.id,
  deviceId,
  readiness,
  appId,
  ...(locationPermission ? { locationPermission } : {}),
  packageName,
  appIdMatches: packageName === appId,
  initialWaitMs,
  screenSize: visualProvider.screenSize,
  operationCount: operations.length,
  captures,
}, null, 2));
