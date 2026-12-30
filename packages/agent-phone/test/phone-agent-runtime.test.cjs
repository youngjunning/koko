const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createPhoneAgentRuntime, describePhoneAgent } = require('../dist');

const lease = { leaseId: 'lease-1', deviceId: 'device-1', providerId: 'cloud-phone' };

function provider(overrides = {}) {
  return {
    id: 'cloud-phone',
    openApp: async input => ({ success: true, appId: input.appId }),
    snapshot: async () => ({ token: 'snapshot-1', hierarchy: 'Home' }),
    tap: async () => ({ success: true }),
    type: async () => ({ success: true }),
    swipe: async () => ({ success: true }),
    screenshot: async () => ({ mimeType: 'image/png', dataBase64: 'aW1hZ2U=' }),
    ...overrides,
  };
}

test('the Phone Agent owns a task loop and delegates typed actions with its active lease', async () => {
  const calls = [];
  let turn = 0;
  const runtime = createPhoneAgentRuntime({
    instructions: 'Observe before acting and verify the result.', lease,
    provider: provider({ snapshot: async (_input, context) => {
      calls.push(['snapshot', context.lease]);
      return { token: 'snapshot-1', hierarchy: 'Home' };
    } }),
    complete: async request => {
      calls.push(['model', request.step]);
      return ++turn === 1
        ? { message: { tool_calls: [{ id: 'call-1', function: { name: 'phone_snapshot', arguments: '{}' } }] } }
        : { message: { content: '已读取当前手机界面。' } };
    },
  });
  const result = await runtime.generate('读取当前页面。');
  assert.equal(result.text, '已读取当前手机界面。');
  assert.deepEqual(calls[1], ['snapshot', lease]);
});

test('the Phone Agent rejects tools outside its provider contract without a device action', async () => {
  let turn = 0;
  let executed = false;
  const runtime = createPhoneAgentRuntime({
    instructions: 'Use only declared tools.', lease,
    provider: provider({ snapshot: async () => { executed = true; } }),
    complete: async request => ++turn === 1
      ? { message: { tool_calls: [{ id: 'call-1', function: { name: 'phone_shell', arguments: '{}' } }] } }
      : { message: { content: JSON.parse(request.messages.at(-1).content).error } },
  });
  const result = await runtime.generate('Continue.');
  assert.equal(executed, false);
  assert.match(result.text, /not authorized/);
});

test('a phone tool call without an id cannot cause a device side effect', async () => {
  let turn = 0;
  let taps = 0;
  const runtime = createPhoneAgentRuntime({
    instructions: 'Use a fresh ref.', lease,
    provider: provider({ tap: async () => { taps++; return { success: true }; } }),
    complete: async request => ++turn === 1
      ? { message: { tool_calls: [{ function: { name: 'phone_tap',
        arguments: '{"snapshotToken":"snapshot-1","ref":"@e1"}' } }] } }
      : { message: { content: JSON.parse(request.messages.at(-1).content).error } },
  });
  const result = await runtime.generate('Tap.');
  assert.equal(taps, 0);
  assert.match(result.text, /without an id/);
});

test('provider cancellation stops the Phone Agent before another model turn', async () => {
  const controller = new AbortController();
  let modelCalls = 0;
  const runtime = createPhoneAgentRuntime({
    instructions: 'Stop on cancellation.', lease,
    provider: provider({ snapshot: async () => {
      controller.abort(new Error('phone task cancelled'));
      controller.signal.throwIfAborted();
    } }),
    complete: async () => {
      modelCalls++;
      return { message: { tool_calls: [{ id: 'call-1', function: { name: 'phone_snapshot', arguments: '{}' } }] } };
    },
  });
  await assert.rejects(runtime.generate('Observe.', { signal: controller.signal }), /phone task cancelled/);
  assert.equal(modelCalls, 1);
});

test('the package reports an Agent contract without claiming a connected provider or CLI', () => {
  const value = describePhoneAgent();
  const { name, version } = require('../package.json');
  assert.equal(value.package, name);
  assert.equal(value.version, version);
  assert.deepEqual(value.providerKinds, ['local-device', 'cloud-phone']);
  assert.equal(value.agentRuntimeAvailable, true);
  assert.equal(value.bundledProviderAvailable, false);
  assert.equal(value.executionAvailable, false);
});
