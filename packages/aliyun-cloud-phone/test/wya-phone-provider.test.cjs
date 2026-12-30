const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createWyaPhoneProvider, createWyaDeviceProvider, WyaPhonePrimitives } = require('../dist');

function handle(overrides = {}) {
  return {
    deviceSize: { width: 720, height: 1280 },
    screenshotFormat: 'png',
    command: { executeCommand: async () => ({ success: true, output: 'mInputShown=false' }) },
    mobile: {
      betaTakeScreenshot: async () => ({ data: Buffer.from('frame') }),
      tap: async () => ({ success: true }),
      swipe: async () => ({ success: true }),
      inputText: async () => ({ success: true }),
      sendKey: async () => ({ success: true }),
      ...overrides,
    },
  };
}

test('WYA device provider exposes a screenshot and direct pixel coordinates', async () => {
  const taps = [];
  const session = handle({ tap: async (x, y) => { taps.push([x, y]); return { success: true }; } });
  const device = createWyaDeviceProvider(session);
  assert.deepEqual(device.screenSize, { width: 720, height: 1280 });
  assert.deepEqual(await device.screenshot(), {
    dataUrl: `data:image/png;base64,${Buffer.from('frame').toString('base64')}`,
    mimeType: 'image/png',
  });
  await device.tap({ x: 360, y: 640 });
  assert.deepEqual(taps, [[360, 640]]);
});

test('WYA text input focuses, replaces and dismisses a visible keyboard', async () => {
  const calls = [];
  const session = handle({
    tap: async (x, y) => { calls.push(['tap', x, y]); return { success: true }; },
    replaceText: async text => { calls.push(['replace', text]); return { success: true }; },
    sendKey: async key => { calls.push(['key', key]); return { success: true }; },
  });
  session.command.executeCommand = async () => ({ success: true, output: 'mInputShown=true' });
  await new WyaPhonePrimitives(session).typeText('Example text', {
    target: { center: [360, 320] }, replace: true, autoDismissKeyboard: true,
  });
  assert.deepEqual(calls, [['tap', 360, 320], ['replace', 'Example text'], ['key', 4]]);
});

test('WYA action failures preserve a stable provider error', async () => {
  const device = createWyaDeviceProvider(handle({
    tap: async () => ({ success: false, errorMessage: 'offline' }),
  }));
  await assert.rejects(device.tap({ x: 1, y: 1 }), /WYA_TAP_FAILED:offline/);
});

function client(ids = ['acp-one', 'acp-two']) {
  return {
    describeAndroidInstances: async request => ({ body: { instanceModel: ids
      .filter(id => !request.androidInstanceIds?.length || request.androidInstanceIds.includes(id))
      .map(androidInstanceId => ({ androidInstanceId, androidInstanceStatus: 'RUNNING' })) } }),
  };
}

test('managed provider requires an explicit discovery scope', () => {
  assert.throws(() => createWyaPhoneProvider({ client: client() }), /WYA_DISCOVERY_SCOPE_REQUIRED/);
});

test('managed provider rejects an incomplete explicit credential before network access', () => {
  assert.throws(() => createWyaPhoneProvider({
    credential: { accessKeyId: 'ak', accessKeySecret: '' }, instanceIds: ['acp-one'],
  }), /WYA_CREDENTIAL_INCOMPLETE/);
});

test('managed provider acquires distinct phones and reuses a released phone', async () => {
  const provider = createWyaPhoneProvider({
    client: client(), instanceIds: ['acp-one', 'acp-two'], connect: async () => handle(),
  });
  const first = await provider.acquire();
  const second = await provider.acquire();
  assert.notEqual(first.instanceId, second.instanceId);
  await assert.rejects(provider.acquire(), /WYA_ACQUIRE_TIMEOUT/);
  const released = first.instanceId;
  await first.release();
  const third = await provider.acquire();
  assert.equal(third.instanceId, released);
  await second.release();
  await third.release();
  await provider.close();
});

test('failed device initialization quarantines that phone and tries the next', async () => {
  const attempts = [];
  const provider = createWyaPhoneProvider({
    client: client(), instanceIds: ['acp-one', 'acp-two'],
    connect: async (_client, id) => {
      attempts.push(id);
      if (id === 'acp-one') throw new Error('offline');
      return handle();
    },
  });
  const lease = await provider.acquire();
  assert.equal(lease.instanceId, 'acp-two');
  assert.deepEqual(attempts, ['acp-one', 'acp-two']);
  await lease.release();
});

test('device operations stop when the shared lease store reports ownership loss', async () => {
  let taps = 0;
  const provider = createWyaPhoneProvider({
    client: client(['acp-one']), instanceIds: ['acp-one'],
    leaseStore: {
      claim: async () => true,
      renew: async () => false,
      release: async () => undefined,
    },
    connect: async () => handle({ tap: async () => { taps++; return { success: true }; } }),
  });
  const lease = await provider.acquire();
  await assert.rejects(lease.device.tap({ x: 1, y: 1 }), /WYA_LEASE_LOST/);
  assert.equal(taps, 0);
});

test('existing-handle overload remains compatible with 0.1 consumers', async () => {
  const device = createWyaPhoneProvider(handle());
  assert.deepEqual(await device.screenshot(), await createWyaDeviceProvider(handle()).screenshot());
});
