const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createVisualPhoneRuntime } = require('../dist');

function fixture(overrides = {}) {
  const calls = [];
  const provider = {
    id: 'wya',
    screenSize: { width: 720, height: 1280 },
    screenshot: async () => ({ mimeType: 'image/png', dataUrl: 'data:image/png;base64,aW1hZ2U=' }),
    tap: async input => { calls.push(['tap', input]); },
    typeText: async input => { calls.push(['type', input]); },
    swipe: async input => { calls.push(['swipe', input]); },
    back: async () => { calls.push(['back']); },
    ...overrides,
  };
  return { calls, runtime: createVisualPhoneRuntime({ provider }) };
}

test('visual runtime converts normalized phone coordinates at the package boundary', async () => {
  const { calls, runtime } = fixture();
  await runtime.execute({ action: 'query', x: 500, y: 250 });
  await runtime.execute({ action: 'swipe', x: 1000, y: 1000, endX: 0, endY: 0 });
  assert.deepEqual(calls, [
    ['tap', { x: 360, y: 320 }],
    ['swipe', { startX: 719, startY: 1279, endX: 0, endY: 0, durationMs: 300 }],
  ]);
});

test('visual runtime supports host-prepared input without refocusing', async () => {
  const { calls, runtime } = fixture();
  await runtime.execute({ action: 'input', x: 500, y: 300, text: 'CZ5102' }, { focusInput: false });
  assert.deepEqual(calls, [['type', {
    text: 'CZ5102', replace: true, autoDismissKeyboard: true,
  }]]);
});

test('visual runtime returns a typed screenshot and rejects invalid coordinates', async () => {
  const { runtime } = fixture();
  assert.deepEqual(await runtime.observe(), {
    mimeType: 'image/png', dataUrl: 'data:image/png;base64,aW1hZ2U=', width: 720, height: 1280,
  });
  await assert.rejects(runtime.execute({ action: 'tap', x: 1001, y: 0 }), /between 0 and 1000/);
});
