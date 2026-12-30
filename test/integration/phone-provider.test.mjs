import assert from 'node:assert/strict';
import { test } from 'node:test';
import phone from '../../packages/agent-phone/dist/index.js';
import wuying from '../../packages/agent-aliyun-cloud-phone/dist/index.js';

test('an application can compose the independently installed phone packages', async () => {
  const taps = [];
  const success = async () => ({ success: true });
  const device = wuying.createWyaDeviceProvider({
    deviceSize: { width: 720, height: 1280 },
    screenshotFormat: 'png',
    mobile: {
      betaTakeScreenshot: async () => ({ data: Buffer.from('frame') }),
      tap: async (x, y) => { taps.push([x, y]); return success(); },
      swipe: success,
      inputText: success,
      sendKey: success,
    },
  });

  const runtime = phone.createVisualPhoneRuntime({ provider: device });
  assert.deepEqual(await runtime.observe(), {
    dataUrl: 'data:image/png;base64,ZnJhbWU=',
    mimeType: 'image/png',
    width: 720,
    height: 1280,
  });
  await runtime.execute({ action: 'tap', x: 500, y: 500 });
  assert.deepEqual(taps, [[360, 640]]);
});
