import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createVisualPhoneRuntime } from '@joyally/agent-phone';
import { createStationPhoneAgent } from '../src/phone-agent.mjs';
import { createAdbPhoneProvider } from '../src/phone/adb-phone-provider.mjs';
import { createAdbVisualPhoneProvider } from '../src/phone/adb-visual-phone-provider.mjs';
import { packageNameFromHierarchy, phoneEvidenceSource, resolvePhoneDeviceKind } from '../src/phone/evidence.mjs';

const lease = { leaseId: 'lease-1', deviceId: 'phone-1', providerId: 'adb:phone-1' };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==', 'base64');
const hierarchy = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><hierarchy><node class="android.widget.FrameLayout" bounds="[0,0][1080,2400]"><node text="杭州" clickable="true" bounds="[20,100][400,180]"/><node class="android.widget.EditText" editable="true" resource-id="search" bounds="[20,200][800,280]"/><node text="静态说明" resource-id="label" bounds="[20,300][400,360]"/></node></hierarchy>';

function adbFixture() {
  const calls = [];
  return {
    calls,
    runAdb: async (args, options = {}) => {
      calls.push(args);
      if (args[0] === 'shell' && args[1] === 'uiautomator') return { stdout: '' };
      if (args[0] === 'shell' && args[1] === 'cmd' && args[2] === 'package') return { stdout: 'phone.app/.MainActivity\n' };
      if (args[0] === 'exec-out' && args[1] === 'cat' && args[2] === '/sdcard/koko-station-window.xml') return { stdout: Buffer.from(hierarchy) };
      if (args[0] === 'shell' && args[1] === '-T' && args[2] === 'screencap') return { stdout: png };
      if (args[0] === 'shell' && args[1] === 'wm') return { stdout: 'Physical size: 1080x2400\n' };
      return { stdout: options.binary ? Buffer.alloc(0) : '' };
    },
  };
}

test('ADB Phone Provider turns a fresh UI hierarchy into lease-bound refs and invalidates them after actions', async () => {
  const fixture = adbFixture();
  const provider = createAdbPhoneProvider({ deviceId: 'phone-1', runAdb: fixture.runAdb });
  const context = { lease };
  const snapshot = await provider.snapshot({}, context);
  assert.match(snapshot.hierarchy, /ref="@e1"/);
  assert.match(snapshot.hierarchy, /ref="@e2"/);
  assert.doesNotMatch(snapshot.hierarchy, /ref="@e3"/);
  assert.deepEqual(fixture.calls[1], ['exec-out', 'cat', '/sdcard/koko-station-window.xml']);
  await provider.tap({ snapshotToken: snapshot.token, ref: '@e1' }, context);
  await assert.rejects(provider.tap({ snapshotToken: snapshot.token, ref: '@e1' }, context), /stale/);
  assert.deepEqual(fixture.calls[2], ['shell', 'input', 'tap', '210', '140']);
});

test('ADB Phone Provider retries one transient UI hierarchy dump failure', async () => {
  const fixture = adbFixture();
  let dumpAttempts = 0;
  const baseRunAdb = fixture.runAdb;
  fixture.runAdb = async (args, options = {}) => {
    if (args[0] === 'shell' && args[1] === 'uiautomator' && ++dumpAttempts === 1) {
      const error = new Error('uiautomator exited while the app was settling');
      error.signal = 'SIGKILL';
      throw error;
    }
    return baseRunAdb(args, options);
  };
  const provider = createAdbPhoneProvider({ deviceId: 'phone-1', runAdb: fixture.runAdb });
  const snapshot = await provider.snapshot({}, { lease });
  assert.match(snapshot.hierarchy, /ref="@e1"/);
  assert.equal(dumpAttempts, 2);
  assert.deepEqual(fixture.calls[1], ['exec-out', 'cat', '/sdcard/koko-station-window.xml']);
});

test('ADB Phone Provider resolves and opens an app without relying on monkey exit codes', async () => {
  const fixture = adbFixture();
  const provider = createAdbPhoneProvider({ deviceId: 'phone-1', runAdb: fixture.runAdb });
  await provider.openApp({ appId: 'com.example.hotel' }, { lease });
  assert.deepEqual(fixture.calls.slice(0, 2), [
    ['shell', 'cmd', 'package', 'resolve-activity', '--brief', 'com.example.hotel'],
    ['shell', 'am', 'start', '-W', '-n', 'phone.app/.MainActivity'],
  ]);
});

test('ADB Phone Provider supports typing, swiping, back and complete screenshots under the same lease', async () => {
  const fixture = adbFixture();
  const provider = createAdbPhoneProvider({ deviceId: 'phone-1', runAdb: fixture.runAdb });
  const context = { lease };
  const snapshot = await provider.snapshot({}, context);
  await provider.type({ snapshotToken: snapshot.token, ref: '@e2', text: 'Hangzhou hotel', clear: true }, context);
  await provider.swipe({ direction: 'up' }, context);
  await provider.back(context);
  const screenshot = await provider.screenshot({}, context);
  assert.equal(screenshot.mimeType, 'image/png');
  assert.deepEqual(Buffer.from(screenshot.dataBase64, 'base64'), png);
  assert.ok(fixture.calls.some(args => args.join(' ') === 'shell -T screencap -p'));
  assert.ok(fixture.calls.some(args => args.join(' ') === 'shell input text Hangzhou%shotel'));
  assert.ok(fixture.calls.some(args => args.join(' ') === 'shell input keyevent 4'));
});

test('ADB Phone Provider delegates non-ASCII text to the host transport', async () => {
  const fixture = adbFixture();
  const inputCalls = [];
  const provider = createAdbPhoneProvider({
    deviceId: 'phone-1',
    runAdb: fixture.runAdb,
    inputText: async (text, context) => inputCalls.push({ text, deviceId: context.lease.deviceId }),
  });
  const context = { lease };
  const snapshot = await provider.snapshot({}, context);
  await provider.type({ snapshotToken: snapshot.token, ref: '@e2', text: '杭州酒店' }, context);
  assert.deepEqual(inputCalls, [{ text: '杭州酒店', deviceId: 'phone-1' }]);
  assert.ok(!fixture.calls.some(args => args.includes('杭州酒店')));
});

test('ADB Phone Provider reports unsupported Unicode input before issuing a bad ADB command', async () => {
  const fixture = adbFixture();
  const provider = createAdbPhoneProvider({ deviceId: 'phone-1', runAdb: fixture.runAdb });
  const context = { lease };
  const snapshot = await provider.snapshot({}, context);
  await assert.rejects(provider.type({ snapshotToken: snapshot.token, ref: '@e2', text: '杭州酒店' }, context), /ASCII only.*inputText/);
  assert.ok(!fixture.calls.some(args => args.includes('杭州酒店')));
});

test('ADB Phone Provider rejects a truncated PNG before returning it to Phone Agent', async () => {
  const fixture = adbFixture();
  fixture.runAdb = async (args, options = {}) => {
    if (args[0] === 'shell' && args[1] === '-T' && args[2] === 'screencap') return { stdout: png.subarray(0, -8) };
    return adbFixture().runAdb(args, options);
  };
  const provider = createAdbPhoneProvider({ deviceId: 'phone-1', runAdb: fixture.runAdb });
  await assert.rejects(provider.screenshot({}, { lease }), /invalid PNG/);
});

test('ADB Phone Provider keeps a complete PNG when the shell process exits after writing it', async () => {
  const fixture = adbFixture();
  fixture.runAdb = async (args, options = {}) => {
    if (args[0] === 'shell' && args[1] === '-T' && args[2] === 'screencap') {
      const error = new Error('adb shell disconnected after frame');
      error.code = 255;
      error.stdout = png;
      throw error;
    }
    return adbFixture().runAdb(args, options);
  };
  const provider = createAdbPhoneProvider({ deviceId: 'phone-1', runAdb: fixture.runAdb });
  const screenshot = await provider.screenshot({}, { lease });
  assert.equal(screenshot.mimeType, 'image/png');
  assert.deepEqual(Buffer.from(screenshot.dataBase64, 'base64'), png);
});

test('ADB Phone Provider classifies a USB read failure as an unavailable device', async () => {
  const fixture = adbFixture();
  fixture.runAdb = async (args, options = {}) => {
    if (args[0] === 'shell' && args.includes('screencap')) {
      const error = new Error('AdbUsbConnection: terminated (data): Undefined error: 0');
      error.stderr = Buffer.from('connection terminated: read failed');
      throw error;
    }
    return adbFixture().runAdb(args, options);
  };
  const provider = createAdbPhoneProvider({ deviceId: 'phone-1', runAdb: fixture.runAdb });
  await assert.rejects(provider.screenshot({}, { lease }), error => error.code === 'ADB_DEVICE_UNAVAILABLE');
});

test('ADB Phone Provider falls back to a device-side screenshot file after a truncated stream', async () => {
  const fixture = adbFixture();
  const baseRunAdb = fixture.runAdb;
  fixture.runAdb = async (args, options = {}) => {
    if (args[0] === 'exec-out' && args[1] === 'cat' && args[2] === '/sdcard/koko-station-screen.png') {
      fixture.calls.push(args);
      return { stdout: png };
    }
    return baseRunAdb(args, options);
  };
  const provider = createAdbPhoneProvider({ deviceId: 'phone-1', runAdb: fixture.runAdb });
  const screenshot = await provider.screenshot({}, { lease });
  assert.equal(screenshot.mimeType, 'image/png');
  assert.deepEqual(Buffer.from(screenshot.dataBase64, 'base64'), png);
  assert.ok(fixture.calls.some(args => args.join(' ') === 'shell screencap -p /sdcard/koko-station-screen.png'));
  assert.ok(fixture.calls.some(args => args.join(' ') === 'exec-out cat /sdcard/koko-station-screen.png'));
});

test('ADB Phone Provider uses the no-PTY stream when device-side screenshot readback fails', async () => {
  const fixture = adbFixture();
  const baseRunAdb = fixture.runAdb;
  fixture.runAdb = async (args, options = {}) => {
    if (args[0] === 'shell' && args[1] === 'screencap') throw new Error('device file write unavailable');
    if (args[0] === 'exec-out' && args[1] === 'cat' && args[2] === '/sdcard/koko-station-screen.png') {
      fixture.calls.push(args);
      return { stdout: Buffer.alloc(0) };
    }
    if (args[0] === 'shell' && args[1] === '-T' && args[2] === 'screencap') {
      fixture.calls.push(args);
      return { stdout: png };
    }
    return baseRunAdb(args, options);
  };
  const provider = createAdbPhoneProvider({ deviceId: 'phone-1', runAdb: fixture.runAdb });
  const screenshot = await provider.screenshot({}, { lease });
  assert.equal(screenshot.mimeType, 'image/png');
  assert.deepEqual(Buffer.from(screenshot.dataBase64, 'base64'), png);
  assert.ok(fixture.calls.some(args => args.join(' ') === 'shell -T screencap -p'));
});

test('ADB Phone Provider reports the transport reset instead of issuing another screenshot after the device disappears', async () => {
  const fixture = adbFixture();
  const baseRunAdb = fixture.runAdb;
  fixture.runAdb = async (args, options = {}) => {
    if (args[0] === 'exec-out' && args[1] === 'cat' && args[2] === '/sdcard/koko-station-screen.png')
      return { stdout: png.subarray(0, -8) };
    if (args[0] === 'get-state') {
      const error = new Error("adb: device 'phone-1' not found");
      error.code = 1;
      throw error;
    }
    return baseRunAdb(args, options);
  };
  const provider = createAdbPhoneProvider({ deviceId: 'phone-1', runAdb: fixture.runAdb });
  await assert.rejects(
    provider.screenshot({}, { lease }),
    error => error.code === 'ADB_DEVICE_UNAVAILABLE' && /transport likely reset/.test(error.message),
  );
  assert.ok(!fixture.calls.some(args => args.join(' ') === 'shell -T screencap -p'));
});

test('ADB Phone Provider can explicitly fall back to a decoded short screenrecord frame', async () => {
  const fixture = adbFixture();
  const baseRunAdb = fixture.runAdb;
  fixture.runAdb = async (args, options = {}) => {
    if (args[0] === 'exec-out' && args[1] === 'screenrecord') {
      fixture.calls.push(args);
      return { stdout: Buffer.from('h264-frame') };
    }
    if (args[0] === 'shell' && args[1] === '-T' && args[2] === 'screencap') {
      fixture.calls.push(args);
      return { stdout: Buffer.alloc(0) };
    }
    return baseRunAdb(args, options);
  };
  const provider = createAdbPhoneProvider({
    deviceId: 'phone-1',
    runAdb: fixture.runAdb,
    screenrecordFallback: true,
    decodeScreenrecordFrame: async input => {
      assert.deepEqual(input, Buffer.from('h264-frame'));
      return png;
    },
  });
  const screenshot = await provider.screenshot({}, { lease });
  assert.equal(screenshot.mimeType, 'image/png');
  assert.deepEqual(Buffer.from(screenshot.dataBase64, 'base64'), png);
  assert.ok(fixture.calls.some(args => args.join(' ') === 'exec-out screenrecord --time-limit 1 --output-format h264 -'));
});

test('ADB Phone Provider can prefer a decoded short screenrecord frame before PNG paths', async () => {
  const fixture = adbFixture();
  fixture.runAdb = async (args, options = {}) => {
    if (args[0] === 'exec-out' && args[1] === 'screenrecord') {
      fixture.calls.push(args);
      return { stdout: Buffer.from('h264-first-frame') };
    }
    return adbFixture().runAdb(args, options);
  };
  const provider = createAdbPhoneProvider({
    deviceId: 'phone-1',
    runAdb: fixture.runAdb,
    screenrecordFirst: true,
    decodeScreenrecordFrame: async input => {
      assert.deepEqual(input, Buffer.from('h264-first-frame'));
      return png;
    },
  });
  const screenshot = await provider.screenshot({}, { lease });
  assert.equal(screenshot.mimeType, 'image/png');
  assert.deepEqual(Buffer.from(screenshot.dataBase64, 'base64'), png);
  assert.equal(fixture.calls.filter(args => args[0] === 'exec-out' && args[1] === 'screenrecord').length, 1);
  assert.ok(!fixture.calls.some(args => args.includes('screencap')));
});

test('ADB Phone Provider can prefer direct exec-out screencap for unstable USB transports', async () => {
  const fixture = adbFixture();
  fixture.runAdb = async (args, options = {}) => {
    if (args.join(' ') === 'exec-out screencap -p') {
      fixture.calls.push(args);
      return { stdout: png };
    }
    return adbFixture().runAdb(args, options);
  };
  const provider = createAdbPhoneProvider({
    deviceId: 'phone-1',
    runAdb: fixture.runAdb,
    screencapFirst: true,
  });
  const screenshot = await provider.screenshot({}, { lease });
  assert.equal(screenshot.mimeType, 'image/png');
  assert.deepEqual(Buffer.from(screenshot.dataBase64, 'base64'), png);
  assert.equal(fixture.calls.filter(args => args.join(' ') === 'exec-out screencap -p').length, 1);
  assert.ok(!fixture.calls.some(args => args.includes('/sdcard/koko-station-screen.png')));
});

test('ADB Phone Provider can prefer a Base64 screencap text stream before PNG paths', async () => {
  const fixture = adbFixture();
  fixture.runAdb = async (args, options = {}) => {
    if (args.join(' ') === 'exec-out sh -c screencap -p | base64') {
      fixture.calls.push(args);
      return { stdout: `${png.toString('base64')}\n` };
    }
    return adbFixture().runAdb(args, options);
  };
  const provider = createAdbPhoneProvider({
    deviceId: 'phone-1',
    runAdb: fixture.runAdb,
    screencapBase64First: true,
  });
  const screenshot = await provider.screenshot({}, { lease });
  assert.equal(screenshot.mimeType, 'image/png');
  assert.deepEqual(Buffer.from(screenshot.dataBase64, 'base64'), png);
  assert.equal(fixture.calls.filter(args => args.join(' ') === 'exec-out sh -c screencap -p | base64').length, 1);
  assert.ok(!fixture.calls.some(args => args.includes('screencap') && !args.includes('base64')));
});

test('ADB visual Phone Provider reuses the lease and exposes coordinate actions for custom-rendered screens', async () => {
  const fixture = adbFixture();
  const visual = await createAdbVisualPhoneProvider({ deviceId: 'phone-1', runAdb: fixture.runAdb, lease });
  assert.deepEqual(visual.screenSize, { width: 1080, height: 2400 });
  const runtime = createVisualPhoneRuntime({ provider: visual });
  await runtime.execute({ action: 'tap', x: 500, y: 529 });
  await runtime.execute({ action: 'input', x: 463, y: 250, text: 'Hangzhou hotel' });
  await runtime.execute({ action: 'swipe', x: 500, y: 792, endX: 500, endY: 208 });
  const screenshot = await runtime.observe();
  assert.match(screenshot.dataUrl, /^data:image\/png;base64,/);
  assert.ok(fixture.calls.some(args => args.join(' ') === 'shell input tap 540 1270'));
  assert.ok(fixture.calls.some(args => args.join(' ') === 'shell input text Hangzhou%shotel'));
  assert.ok(fixture.calls.some(args => args.join(' ') === 'shell input swipe 540 1901 540 499 300'));
});

test('ADB Phone Provider refuses a lease for another device before executing a command', async () => {
  const fixture = adbFixture();
  const provider = createAdbPhoneProvider({ deviceId: 'phone-1', runAdb: fixture.runAdb });
  await assert.rejects(provider.screenshot({}, { lease: { ...lease, deviceId: 'phone-2' } }), /does not match/);
  assert.equal(fixture.calls.length, 0);
});

test('Koko Station binds the published Phone Agent runtime without adding a second task loop', async () => {
  let turns = 0;
  const fixture = adbFixture();
  const provider = createAdbPhoneProvider({ deviceId: 'phone-1', runAdb: fixture.runAdb });
  const runtime = createStationPhoneAgent({
    instructions: 'Use the phone tools.', lease,
    provider,
    complete: async request => ++turns === 1
      ? { message: { tool_calls: [{ id: 'snapshot-1', function: { name: 'phone_snapshot', arguments: '{}' } }] } }
      : { message: { content: JSON.parse(request.messages.at(-1).content).token ? '已读取手机界面。' : '读取失败。' } },
  });
  const result = await runtime.generate('读取当前手机界面。');
  assert.equal(result.text, '已读取手机界面。');
  assert.equal(turns, 2);
});

test('phone evidence labels the device source and front package without claiming business success', () => {
  assert.equal(resolvePhoneDeviceKind('real-device'), 'real-device');
  assert.equal(resolvePhoneDeviceKind(undefined), 'unknown');
  assert.equal(phoneEvidenceSource('fixture'), 'fixture');
  assert.equal(phoneEvidenceSource('unknown'), 'unclassified');
  assert.equal(packageNameFromHierarchy('<node package="com.example.hotel"/>'), 'com.example.hotel');
  assert.throws(() => resolvePhoneDeviceKind('mock-page'), /KOKO_PHONE_DEVICE_KIND/);
});

