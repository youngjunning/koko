import { createAdbPhoneProvider } from '../src/phone/adb-phone-provider.mjs';
import { createAdbLocationPermissionHost } from '../src/phone/adb-location-permission.mjs';
import { createAdbDeviceReadiness } from '../src/phone/adb-device-readiness.mjs';
import { createMacUsbHardwareProbe } from '../src/phone/usb-hardware-probe.mjs';
import { packageNameFromHierarchy, phoneEvidenceSource, resolvePhoneDeviceKind } from '../src/phone/evidence.mjs';

const deviceId = process.env.KOKO_PHONE_DEVICE?.trim();
if (!deviceId) {
  throw new Error('Set KOKO_PHONE_DEVICE to an attached ADB device or emulator serial.');
}

const adbPath = process.env.KOKO_ADB_PATH?.trim() || 'adb';
const readiness = await createAdbDeviceReadiness({ adbPath, hardwareProbe: createMacUsbHardwareProbe() }).requireReady(deviceId);
const appId = process.env.KOKO_PHONE_APP?.trim();
const deviceKind = resolvePhoneDeviceKind(process.env.KOKO_PHONE_DEVICE_KIND);
const provider = createAdbPhoneProvider({
  deviceId,
  adbPath,
  screenrecordFallback: process.env.KOKO_PHONE_SCREENRECORD === '1',
  screenrecordFirst: process.env.KOKO_PHONE_SCREENRECORD_FIRST === '1',
  screencapFirst: process.env.KOKO_PHONE_SCREENCAP_FIRST === '1',
  screencapBase64First: process.env.KOKO_PHONE_SCREENCAP_BASE64 === '1',
  ffmpegPath: process.env.KOKO_FFMPEG_PATH,
});
const checkLocation = process.env.KOKO_PHONE_CHECK_LOCATION === 'true';
const grantLocation = process.env.KOKO_PHONE_GRANT_LOCATION === 'true';
if (checkLocation && !appId) throw new Error('KOKO_PHONE_APP is required when KOKO_PHONE_CHECK_LOCATION=true.');
const locationHost = checkLocation ? createAdbLocationPermissionHost({ deviceId, adbPath }) : undefined;
const locationPermission = checkLocation
  ? await locationHost.prepare({ packages: [appId], grant: grantLocation })
  : undefined;
const lease = {
  leaseId: process.env.KOKO_PHONE_LEASE_ID?.trim() || `live-${deviceId}`,
  deviceId,
  providerId: provider.id,
};
const context = { lease, signal: new AbortController().signal, step: 0 };
if (appId) await provider.openApp({ appId }, context);
const snapshot = await provider.snapshot({}, context);
const screenshot = await provider.screenshot({}, context);
const packageName = packageNameFromHierarchy(snapshot.hierarchy);
const actionableRefs = snapshot.hierarchy.match(/ref="@e\d+"/g)?.length || 0;

console.log(JSON.stringify({
  evidence: {
    deviceKind,
    source: phoneEvidenceSource(deviceKind),
    businessAssertion: 'host-required',
  },
  provider: provider.id,
  deviceId,
  readiness,
  ...(appId ? { appId } : {}),
  ...(locationPermission ? { locationPermission } : {}),
  packageName,
  ...(appId ? { appIdMatches: packageName === appId } : {}),
  actionableRefs,
  screenshot: {
    mimeType: screenshot.mimeType,
    bytes: Buffer.byteLength(screenshot.dataBase64, 'base64'),
  },
}, null, 2));
