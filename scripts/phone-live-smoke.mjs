import { createAdbPhoneProvider } from '../src/phone/adb-phone-provider.mjs';

const deviceId = process.env.KOKO_PHONE_DEVICE?.trim();
if (!deviceId) {
  throw new Error('Set KOKO_PHONE_DEVICE to an attached ADB device or emulator serial.');
}

const adbPath = process.env.KOKO_ADB_PATH?.trim() || 'adb';
const appId = process.env.KOKO_PHONE_APP?.trim();
const provider = createAdbPhoneProvider({ deviceId, adbPath });
const lease = {
  leaseId: process.env.KOKO_PHONE_LEASE_ID?.trim() || `live-${deviceId}`,
  deviceId,
  providerId: provider.id,
};
const context = { lease, signal: new AbortController().signal, step: 0 };
if (appId) await provider.openApp({ appId }, context);
const snapshot = await provider.snapshot({}, context);
const screenshot = await provider.screenshot({}, context);
const packageName = snapshot.hierarchy.match(/package="([^"]+)"/)?.[1] || undefined;
const actionableRefs = snapshot.hierarchy.match(/ref="@e\d+"/g)?.length || 0;

console.log(JSON.stringify({
  provider: provider.id,
  deviceId,
  ...(appId ? { appId } : {}),
  packageName,
  actionableRefs,
  screenshot: {
    mimeType: screenshot.mimeType,
    bytes: Buffer.byteLength(screenshot.dataBase64, 'base64'),
  },
}, null, 2));
