import test from 'node:test';
import assert from 'node:assert/strict';
import { createMacUsbHardwareProbe, parseUsbHostDevices } from '../src/phone/usb-hardware-probe.mjs';
import { createAdbDeviceReadiness } from '../src/phone/adb-device-readiness.mjs';

const ioreg = `+-o Redmi K70@00100000  <class IOUSBHostDevice, id 0x1, registered, matched, active>
  {
    "USB Product Name" = "Redmi K70"
    "USB Vendor Name" = "Xiaomi"
    "USB Serial Number" = "c6fe3708"
  }
`;

test('parses USB hardware identity without retaining unrelated descriptors', () => {
  assert.deepEqual(parseUsbHostDevices(ioreg), [{ name: 'Redmi K70', product: 'Redmi K70', vendor: 'Xiaomi', serial: 'c6fe3708' }]);
});

test('detects physical Redmi hardware while ADB remains unavailable', async () => {
  const hardwareProbe = createMacUsbHardwareProbe({ platform: 'darwin', runIoreg: async () => ({ stdout: ioreg }) });
  const readiness = createAdbDeviceReadiness({
    runAdb: async () => ({ stdout: 'List of devices attached\nemulator-5554\tdevice\n' }),
    hardwareProbe,
  });
  const result = await readiness.inspect('redmi-k70');
  assert.equal(result.status, 'device-unavailable');
  assert.equal(result.hardware.hardwareDetected, true);
  assert.equal(result.hardware.hardware.serial, 'c6fe3708');
});

test('keeps unsupported host hardware state explicit', async () => {
  const hardwareProbe = createMacUsbHardwareProbe({ platform: 'linux' });
  const result = await hardwareProbe.inspect('redmi-k70');
  assert.equal(result.supported, false);
  assert.equal(result.hardwareDetected, undefined);
});
