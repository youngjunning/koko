import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdbDeviceReadiness, parseAdbDevices } from '../src/phone/adb-device-readiness.mjs';

test('parses attached ADB devices without selecting a fallback', () => {
  const devices = parseAdbDevices('List of devices attached\nemulator-5554\tdevice product:sdk_gphone64_arm64 model:sdk_gphone64_arm64\n');
  assert.deepEqual(devices, [{
    deviceId: 'emulator-5554', state: 'device',
    details: { product: 'sdk_gphone64_arm64', model: 'sdk_gphone64_arm64' },
  }]);
});

test('reports a requested device as unavailable when ADB only has another device', async () => {
  const readiness = createAdbDeviceReadiness({ runAdb: async () => ({ stdout: 'List of devices attached\nemulator-5554\tdevice\n' }) });
  const result = await readiness.inspect('redmi-k70');
  assert.equal(result.status, 'device-unavailable');
  await assert.rejects(readiness.requireReady('redmi-k70'), error => error.code === 'device-unavailable');
});

test('keeps an unauthorized or offline device separate from unavailable', async () => {
  const readiness = createAdbDeviceReadiness({ runAdb: async () => ({ stdout: 'List of devices attached\nredmi-k70\tunauthorized usb:1-1\n' }) });
  const result = await readiness.inspect('redmi-k70');
  assert.equal(result.status, 'device-not-ready');
  assert.equal(result.device.state, 'unauthorized');
});
