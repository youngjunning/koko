const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createWyaTransportRouter } = require('../dist/stream');
const { quoteShellArg } = require('../dist/shell');

const shortCommand = { commandContent: "sh -c 'input tap 1 2'" };

test('shares a failed Stream connection and falls back before dispatch', async () => {
  let attempts = 0;
  let openApiCalls = 0;
  let diagnostics = 0;
  const router = createWyaTransportRouter({
    instanceId: 'acp-test',
    async connectStream() { attempts++; throw new Error('ticket failed'); },
    async openApi() { openApiCalls++; return {}; },
    async assertActive() {},
    onConnectFailure(error) { diagnostics++; return { reason: error.message }; },
  });
  await Promise.all([
    router.invoke('RunSyncCommand', shortCommand),
    router.invoke('RunSyncCommand', shortCommand),
    router.capture(),
  ]);
  assert.equal(attempts, 1);
  assert.equal(diagnostics, 1);
  assert.equal(openApiCalls, 2);
  assert.deepEqual(router.metrics(), {
    mode: 'openapi', streamFallback: true, streamFailure: { reason: 'ticket failed' },
  });
  await router.close();
});

test('routes long reads before opening Stream and never replays a failed device action', async () => {
  let openApiCalls = 0;
  let connects = 0;
  let dispatched = 0;
  let closes = 0;
  const router = createWyaTransportRouter({
    instanceId: 'acp-test',
    async connectStream() {
      connects++;
      return {
        async execute() { dispatched++; throw new Error('action outcome unknown'); },
        async capture() { throw new Error('capture failed'); },
        async close() { closes++; },
      };
    },
    async openApi() { openApiCalls++; return {}; },
    async assertActive() {},
    onConnectFailure() { assert.fail('an established Stream is not a connect failure'); },
  });
  await router.invoke('RunSyncCommand', { commandContent: `sh -c ${quoteShellArg('logcat -d | tail')}` });
  await router.invoke('RunSyncCommand', shortCommand, 5000, 'command-api');
  await router.invoke('RunSyncCommand', { commandContent: `sh -c ${quoteShellArg('uiautomator dump /sdcard/custom-window.xml >/dev/null')}` });
  assert.equal(connects, 0);
  await assert.rejects(router.invoke('RunSyncCommand', shortCommand), /action outcome unknown/);
  await assert.rejects(router.capture(), /capture failed/);
  assert.equal(dispatched, 1);
  assert.equal(openApiCalls, 3);
  await router.close();
  assert.equal(closes, 1);
});

test('checks active authority on every path and rejects operations after close', async () => {
  let active = false;
  let dispatched = 0;
  const router = createWyaTransportRouter({
    instanceId: 'acp-test',
    async connectStream() { assert.fail('must not start Stream without authority'); },
    async openApi() { dispatched++; return {}; },
    async assertActive() { if (!active) throw new Error('lease expired'); },
    onConnectFailure() { assert.fail('expired authorization is not a Stream failure'); },
  });
  const onAuthorized = () => { assert.fail('a rejected operation was dispatched'); };
  await assert.rejects(router.invoke('RunSyncCommand', shortCommand, 500, 'command-api', onAuthorized), /lease expired/);
  await assert.rejects(router.invoke('DescribeTasks', {}, undefined, undefined, onAuthorized), /lease expired/);
  await assert.rejects(router.capture(), /lease expired/);
  active = true;
  const closing = router.close();
  assert.equal(router.close(), closing);
  await closing;
  await assert.rejects(router.invoke('RunSyncCommand', shortCommand), /TRANSPORT_CLOSED/);
  await assert.rejects(router.capture(), /TRANSPORT_CLOSED/);
  assert.equal(dispatched, 0);
});

test('a failing diagnostics sink cannot block safe fallback', async () => {
  const router = createWyaTransportRouter({
    instanceId: 'acp-test',
    async connectStream() { throw new Error('connection unavailable'); },
    async openApi() { return { data: [{ output: 'fallback' }] }; },
    async assertActive() {},
    onConnectFailure() { throw new Error('logging unavailable'); },
  });
  assert.equal((await router.invoke('RunSyncCommand', shortCommand)).data[0].output, 'fallback');
  assert.equal(router.metrics().streamFallback, true);
});

test('close wins before a queued Stream connection starts', async () => {
  let releaseAuthority;
  const authority = new Promise(resolve => { releaseAuthority = resolve; });
  let connects = 0;
  const router = createWyaTransportRouter({
    instanceId: 'acp-test',
    async connectStream() { connects++; throw new Error('must not connect'); },
    async openApi() { assert.fail('must not fall back after close'); },
    assertActive: () => authority,
    onConnectFailure() { assert.fail('closing is not a Stream failure'); },
  });
  const rejected = assert.rejects(router.invoke('RunSyncCommand', shortCommand), /TRANSPORT_CLOSED/);
  releaseAuthority();
  queueMicrotask(() => { void router.close(); });
  await rejected;
  await router.close();
  assert.equal(connects, 0);
});

test('closes a Stream when the host closes the router during connection setup', async () => {
  let closes = 0;
  const router = createWyaTransportRouter({
    instanceId: 'acp-test',
    async connectStream() {
      void router.close();
      return {
        async capture() { assert.fail('must not capture after close'); },
        async close() { closes++; },
      };
    },
    async openApi() { assert.fail('must not fall back after close'); },
    async assertActive() {},
    onConnectFailure() { assert.fail('closing is not a Stream failure'); },
  });

  await assert.rejects(router.capture(), /TRANSPORT_CLOSED/);
  await router.close();
  assert.equal(closes, 1);
});

test('rechecks the lease before opening Stream without caching a rejected lease as a fallback', async () => {
  let active = true;
  let revokeBeforeConnecting = true;
  let connects = 0;
  const frame = Buffer.from('fixture-image');
  const router = createWyaTransportRouter({
    instanceId: 'acp-test',
    async connectStream() {
      connects++;
      return { async capture() { return frame; }, async close() {} };
    },
    async openApi() { assert.fail('must not fall back after the lease expired'); },
    async assertActive() {
      if (!active) throw new Error('lease expired');
      if (revokeBeforeConnecting) {
        revokeBeforeConnecting = false;
        queueMicrotask(() => { active = false; });
      }
    },
    onConnectFailure() { assert.fail('expired lease is not a Stream failure'); },
  });

  await assert.rejects(router.capture(), /lease expired/);
  assert.equal(connects, 0);
  assert.equal(await router.metrics(), undefined);

  active = true;
  assert.equal(await router.capture(), frame);
  assert.equal(connects, 1);
  await router.close();
});

for (const invalidation of ['lease expiry', 'close']) {
  test(`discards a pending Stream screenshot after ${invalidation}`, async () => {
    let active = true;
    const started = Promise.withResolvers();
    const pendingFrame = Promise.withResolvers();
    const router = createWyaTransportRouter({
      instanceId: 'acp-test',
      async connectStream() {
        return {
          capture() {
            started.resolve();
            return pendingFrame.promise;
          },
          async close() {},
        };
      },
      async openApi() { assert.fail('must not fall back for an in-flight capture'); },
      async assertActive() { if (!active) throw new Error('lease expired'); },
      onConnectFailure() { assert.fail('frame rejection is not a Stream failure'); },
    });

    const capture = router.capture();
    await started.promise;
    if (invalidation === 'lease expiry') active = false;
    else await router.close();
    const rejected = assert.rejects(capture, invalidation === 'lease expiry' ? /lease expired/ : /TRANSPORT_CLOSED/);
    pendingFrame.resolve(Buffer.from('fixture-image'));
    await rejected;
    await router.close();
  });
}
