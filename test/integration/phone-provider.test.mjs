import assert from 'node:assert/strict';
import { test } from 'node:test';
import phone from '../../packages/agent-phone/dist/index.js';

test('the phone agent can use an existing Wuying session', async () => {
  const taps = [];
  const success = async () => ({ success: true });
  const runtime = phone.createAliyunCloudPhoneRuntime({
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

  assert.deepEqual(await runtime.observe(), {
    dataUrl: 'data:image/png;base64,ZnJhbWU=',
    mimeType: 'image/png',
    width: 720,
    height: 1280,
  });
  await runtime.execute({ action: 'tap', x: 500, y: 500 });
  assert.deepEqual(taps, [[360, 640]]);
});
