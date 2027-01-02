import { createAdbLocationPermissionHost } from '../src/phone/adb-location-permission.mjs';
import { resolvePhoneDeviceKind, phoneEvidenceSource } from '../src/phone/evidence.mjs';

const deviceId = process.env.KOKO_PHONE_DEVICE?.trim();
const packageNames = (process.env.KOKO_PHONE_APPS ?? '').split(',').map(value => value.trim()).filter(Boolean);
if (!deviceId) throw new Error('Set KOKO_PHONE_DEVICE to an attached ADB device or emulator serial.');
if (!packageNames.length) throw new Error('Set KOKO_PHONE_APPS to a comma-separated package list.');

const host = createAdbLocationPermissionHost({
  adbPath: process.env.KOKO_ADB_PATH,
  deviceId,
});
const result = await host.prepare({
  packages: packageNames,
  grant: process.env.KOKO_PHONE_GRANT === 'true',
});

console.log(JSON.stringify({
  evidence: {
    deviceKind: resolvePhoneDeviceKind(process.env.KOKO_PHONE_DEVICE_KIND),
    source: phoneEvidenceSource(resolvePhoneDeviceKind(process.env.KOKO_PHONE_DEVICE_KIND)),
    businessAssertion: 'host-required',
  },
  ...result,
}, null, 2));
