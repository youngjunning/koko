const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createWebExtensionHostSession: createRawWebExtensionHostSession } = require('@joyally/agent-browser-extension');
const { assertJsonValue, PAGE_MESSAGE_MAX_BYTES } = require('../dist/message-json.js');

// Existing host fixtures emulate a content script that echoes the request identity.
function createWebExtensionHostSession(options) {
  const send = options.api.tabs.sendMessage;
  options.api.tabs.sendMessage = async (tabId, message, settings) => {
    const reply = await send(tabId, message, settings);
    return reply && { ...reply, protocolVersion: message.protocolVersion, requestId: message.requestId };
  };
  return createRawWebExtensionHostSession(options);
}

function browserEvent() {
  const listeners = new Set();
  return { addListener(listener) { listeners.add(listener); }, removeListener(listener) { listeners.delete(listener); },
    fire(...args) { for (const listener of listeners) listener(...args); },
    get size() { return listeners.size; } };
}

test('a child-frame session binds both URLs and routes observation and action to that frame', async () => {
  const topUrl = 'https://example.test/task';
  const frameUrl = 'https://widgets.test/form';
  const committed = browserEvent();
  const sent = [];
  const checked = [];
  const session = createWebExtensionHostSession({
    api: {
      tabs: {
        async get() { return { url: topUrl }; },
        async sendMessage(_tabId, message, options) {
          sent.push({ command: message.command, options });
          return message.command.kind === 'snapshot'
            ? { ok: true, result: { snapshot: 'button "Submit" [ref=@e1]',
              documentEpoch: 'frame-document-1', documentUrl: frameUrl } }
            : { ok: true, result: { success: true } };
        },
      },
      webNavigation: { async getFrame(input) {
        assert.deepEqual(input, { tabId: 7, frameId: 5 });
        return { url: frameUrl };
      }, onCommitted: committed },
      permissions: { async contains(input) { checked.push(input.origins[0]); return true; } },
    }, tabId: 7, frameId: 5, messageType: 'TASK_COMMAND',
    isAllowedUrl: url => [topUrl, frameUrl].includes(url), permissionOrigins: ['https://example.test/*', 'https://widgets.test/*'],
  });
  const observed = await session.send({ kind: 'snapshot' });
  assert.equal(observed.result.snapshot, 'button "Submit" [ref=@e1]');
  assert.deepEqual(session.identity(), { tabId: 7, frameId: 5, documentEpoch: 'frame-document-1' });
  assert.ok(checked.includes('https://example.test/*'));
  assert.ok(checked.includes('https://widgets.test/*'));
  assert.equal((await session.capabilities())['tab.screenshot'].availability, 'unsupported');
  assert.equal((await session.capabilities())['tab.navigate'].availability, 'unsupported');
  await session.send({ kind: 'click', input: { ref: '@e1' } });
  assert.deepEqual(sent.map(item => item.options), [{ frameId: 5 }, { frameId: 5 }]);
  assert.equal(sent[1].command.expectedDocumentEpoch, 'frame-document-1');
  await assert.rejects(session.send({ kind: 'goto', input: { url: topUrl } }), /frame session cannot navigate/);
  await assert.rejects(session.send({ kind: 'screenshot' }), /cannot be attributed to one child frame/);
  await session.send({ kind: 'snapshot' });
  committed.fire({ tabId: 7, frameId: 5, url: frameUrl });
  assert.equal(session.identity().documentEpoch, undefined);
  await assert.rejects(session.send({ kind: 'click', input: { ref: '@e1' } }), /fresh snapshot/);
  await session.close();
  assert.equal(committed.size, 0);
});

test('separate top and frame URL policies cannot promote a child origin to a task tab', async () => {
  const topUrl = 'https://example.test/task';
  const frameUrl = 'https://widgets.test/form';
  let currentTop = topUrl;
  let sent = 0;
  let navigated = 0;
  const api = {
    tabs: {
      async get() { return { url: currentTop }; },
      async update() { navigated++; return { url: frameUrl }; },
      async sendMessage(_tabId, message) {
        sent++;
        return { ok: true, result: { snapshot: 'button "Submit" [ref=@e1]',
          documentEpoch: 'frame-document-1', documentUrl: frameUrl },
          protocolVersion: message.protocolVersion, requestId: message.requestId };
      },
    },
    webNavigation: { async getFrame() { return { url: frameUrl }; } },
    permissions: { async contains() { return true; } },
  };
  const options = { api, tabId: 7, messageType: 'TASK_COMMAND',
    isAllowedTopUrl: url => url === topUrl,
    isAllowedUrl: url => [topUrl, frameUrl].includes(url),
    permissionOrigins: ['https://example.test/*', 'https://widgets.test/*'] };
  const child = createRawWebExtensionHostSession({ ...options, frameId: 5 });
  await child.send({ kind: 'snapshot' });
  currentTop = frameUrl;
  await assert.rejects(child.send({ kind: 'snapshot' }), /bound tab is no longer an allowed task page/);
  assert.equal(sent, 1);
  const main = createRawWebExtensionHostSession(options);
  await assert.rejects(main.send({ kind: 'goto', input: { url: frameUrl } }), /outside the allowed browser scope/);
  assert.equal(navigated, 0);
});

test('a child-frame snapshot only accepts reinjection of its exact frame', async () => {
  let injectedFrame = 0;
  let sends = 0;
  const target = { tabId: 7, frameIds: [5] };
  const session = createWebExtensionHostSession({
    api: {
      tabs: {
        async get() { return { url: 'https://example.test/task' }; },
        async sendMessage() {
          sends++;
          if (sends <= 2) throw new Error('No receiving end');
          return { ok: true, result: { snapshot: 'button "Submit" [ref=@e1]',
            documentEpoch: 'frame-document-1', documentUrl: 'https://widgets.test/form' } };
        },
      },
      webNavigation: { async getFrame() { return { url: 'https://widgets.test/form' }; } },
      permissions: { async contains() { return true; } },
      scripting: { async executeScript(input) {
        assert.deepEqual(input.target, target);
        return [{ frameId: injectedFrame }];
      } },
    }, tabId: 7, frameId: 5, messageType: 'TASK_COMMAND',
    isAllowedUrl: url => ['https://example.test/task', 'https://widgets.test/form'].includes(url),
    injectionFiles: ['content.js'], permissionOrigins: ['https://example.test/*', 'https://widgets.test/*'],
  });
  await assert.rejects(session.send({ kind: 'snapshot' }), /bound task frame was not injected/);
  assert.equal(sends, 1);
  injectedFrame = 5;
  const observed = await session.send({ kind: 'snapshot' });
  assert.equal(observed.result.snapshot, 'button "Submit" [ref=@e1]');
  assert.equal(sends, 3);
});

test('a child frame refuses a host without persistent permission checks', () => {
  const base = { tabs: { get: async () => ({ url: 'https://example.test/task' }), sendMessage: async () => ({ ok: true }) } };
  const options = { tabId: 7, frameId: 5, messageType: 'TASK_COMMAND',
    isAllowedUrl: url => url === 'https://example.test/task', permissionOrigins: ['https://example.test/*'] };
  assert.throws(() => createRawWebExtensionHostSession({ ...options, api: base }), /persistent site permission checks/);
  assert.throws(() => createRawWebExtensionHostSession({ ...options, api: {
    ...base, permissions: { contains: async () => true },
  }, permissionOrigins: [] }), /persistent site permission checks/);
});

test('a child frame cannot borrow permission from only the top page or only the frame', async () => {
  const granted = new Set(['https://widgets.test/*']);
  let sent = 0;
  const session = createWebExtensionHostSession({
    api: {
      tabs: {
        async get() { return { url: 'https://example.test/task' }; },
        async sendMessage() {
          sent++;
          return { ok: true, result: { snapshot: 'button "Submit" [ref=@e1]',
            documentEpoch: 'frame-document', documentUrl: 'https://widgets.test/form' } };
        },
      },
      webNavigation: { async getFrame() { return { url: 'https://widgets.test/form' }; } },
      permissions: { async contains(input) { return granted.has(input.origins[0]); } },
    }, tabId: 7, frameId: 5, messageType: 'TASK_COMMAND',
    isAllowedUrl: url => ['https://example.test/task', 'https://widgets.test/form'].includes(url),
    permissionOrigins: ['https://example.test/*', 'https://widgets.test/*'],
  });
  await assert.rejects(session.send({ kind: 'snapshot' }), /permission is not granted/);
  granted.clear();
  granted.add('https://example.test/*');
  await assert.rejects(session.send({ kind: 'snapshot' }), /permission is not granted/);
  assert.equal(sent, 0);
  granted.add('https://widgets.test/*');
  assert.equal((await session.send({ kind: 'snapshot' })).ok, true);
  assert.equal(sent, 1);
});

test('page replies must echo the current request before the host accepts them', async () => {
  const sent = [];
  const session = createRawWebExtensionHostSession({
    api: { tabs: {
      async get() { return { url: 'https://example.test/task' }; },
      async sendMessage(_tabId, message) {
        sent.push(message);
        return { protocolVersion: message.protocolVersion, requestId: sent.length === 1 ? message.requestId : 'another-request', ok: true,
          result: message.command.kind === 'snapshot'
            ? { snapshot: 'button [ref=@e1]', documentEpoch: 'document-1', documentUrl: 'https://example.test/task' }
            : { success: true } };
      },
    } },
    tabId: 7, messageType: 'TASK_COMMAND', isAllowedUrl: url => url === 'https://example.test/task',
  });
  const first = await session.send({ kind: 'snapshot' });
  assert.equal(first.result.snapshot, 'button [ref=@e1]');
  assert.equal('requestId' in first, false);
  await assert.rejects(session.send({ kind: 'click', input: { ref: '@e1' } }), /outcome is unknown/);
  assert.equal(session.identity().documentEpoch, undefined);
  await assert.rejects(session.send({ kind: 'snapshot' }), /did not match its request/);
  assert.notEqual(sent[0].requestId, sent[1].requestId);
  assert.notEqual(sent[1].requestId, sent[2].requestId);
});

test('an old content script cannot establish a snapshot identity or receive an action', async () => {
  let sent = 0;
  const session = createRawWebExtensionHostSession({
    api: { tabs: {
      async get() { return { url: 'https://example.test/task' }; },
      async sendMessage(_tabId, message) {
        sent++;
        assert.equal(message.protocolVersion, 2);
        return { requestId: message.requestId, ok: true,
          result: { snapshot: 'button [ref=@e1]', documentEpoch: 'old-page', documentUrl: 'https://example.test/task' } };
      },
    } }, tabId: 7, messageType: 'TASK_COMMAND', isAllowedUrl: url => url === 'https://example.test/task',
  });
  await assert.rejects(session.send({ kind: 'snapshot' }), /protocol mismatch.*Reload the extension.*refresh the task page/);
  assert.equal(session.identity().documentEpoch, undefined);
  await assert.rejects(session.send({ kind: 'click', input: { ref: '@e1' } }), /fresh snapshot/);
  assert.equal(sent, 1);
});

test('non-JSON commands are rejected before binding or sending to the page', async () => {
  let bound = 0;
  let sent = 0;
  const session = createRawWebExtensionHostSession({
    api: { tabs: {
      async get() { bound++; return { url: 'https://example.test/task' }; },
      async sendMessage() { sent++; throw new Error('No command should reach the page.'); },
    } }, tabId: 7, messageType: 'TASK_COMMAND', isAllowedUrl: url => url === 'https://example.test/task',
  });
  const circular = {}; circular.self = circular;
  for (const input of [{ note: undefined }, { note: new Map([['key', 'value']]) },
    { note: Number.NaN }, { note: circular }, { note: new URL('https://example.test/') }]) {
    await assert.rejects(session.send({ kind: 'snapshot', input }), /JSON|circular/);
  }
  let getterCalls = 0;
  const tagged = {};
  Object.defineProperty(tagged, Symbol.toStringTag, { get() { getterCalls++; return 'Object'; } });
  await assert.rejects(session.send({ kind: 'snapshot', input: { note: tagged } }), /symbol key/);
  assert.equal(getterCalls, 0);
  assert.equal(bound, 0);
  assert.equal(sent, 0);
});

test('page message size counts encoded JSON bytes, including Unicode and escapes', () => {
  assert.doesNotThrow(() => assertJsonValue('a'.repeat(PAGE_MESSAGE_MAX_BYTES - 2)));
  assert.throws(() => assertJsonValue('a'.repeat(PAGE_MESSAGE_MAX_BYTES - 1)), /byte limit/);
  assert.throws(() => assertJsonValue('中'.repeat(350_000)), /byte limit/);
  assert.throws(() => assertJsonValue('\n'.repeat(530_000)), /byte limit/);
});

test('an inherited toJSON cannot replace a checked page message with a larger one', () => {
  const prototype = Object.create(null);
  prototype.toJSON = () => ({ payload: 'x'.repeat(PAGE_MESSAGE_MAX_BYTES) });
  const command = Object.create(prototype);
  command.kind = 'snapshot';
  assert.ok(Buffer.byteLength(JSON.stringify(command)) > PAGE_MESSAGE_MAX_BYTES);
  assert.throws(() => assertJsonValue(command), /inherit toJSON/);
  const array = [];
  Object.defineProperty(array, 'toJSON', { value: () => ['x'.repeat(PAGE_MESSAGE_MAX_BYTES)] });
  assert.throws(() => assertJsonValue(array), /toJSON/);
});

test('an oversized page command is refused before tab binding', async () => {
  let bound = 0;
  let sent = 0;
  const session = createRawWebExtensionHostSession({
    api: { tabs: {
      async get() { bound++; return { url: 'https://example.test/task' }; },
      async sendMessage() { sent++; throw new Error('Command should not be sent.'); },
    } }, tabId: 7, messageType: 'TASK_COMMAND', isAllowedUrl: url => url === 'https://example.test/task',
  });
  await assert.rejects(session.send({ kind: 'type', input: { ref: '@e1', text: '中'.repeat(350_000) } }), /byte limit/);
  assert.equal(bound, 0);
  assert.equal(sent, 0);
});

test('unsupported JSON command fields cannot be silently dropped by the page', async () => {
  let bound = 0;
  let sent = 0;
  const session = createRawWebExtensionHostSession({
    api: { tabs: {
      async get() { bound++; return { url: 'https://example.test/task' }; },
      async sendMessage() { sent++; throw new Error('No invalid command should reach the page.'); },
    } }, tabId: 7, messageType: 'TASK_COMMAND', isAllowedUrl: url => url === 'https://example.test/task',
  });
  for (const command of [
    { kind: 'snapshot', input: { offset: 1 } },
    { kind: 'click', input: { ref: '@e1', credential: true } },
    { kind: 'type', input: { ref: '@e1', text: 3 } },
    { kind: 'select', input: { ref: '@e1', value: 'a', label: 'A' } },
    { kind: 'scroll', input: { direction: 'down', amount: 2000 } },
    { kind: 'unknown', input: {} },
  ]) await assert.rejects(session.send(command), /not supported|invalid/);
  assert.equal(bound, 0);
  assert.equal(sent, 0);
});

test('a non-JSON page result cannot become a successful observation or action', async () => {
  let calls = 0;
  const session = createRawWebExtensionHostSession({
    api: { tabs: {
      async get() { return { url: 'https://example.test/task' }; },
      async sendMessage(_tabId, message) {
        calls++;
        const snapshot = { snapshot: 'button [ref=@e1]', documentEpoch: 'document-1',
          documentUrl: 'https://example.test/task' };
        if (calls === 1) snapshot.extra = new Map([['hidden', 'value']]);
        return { protocolVersion: message.protocolVersion, requestId: message.requestId, ok: true, result: message.command.kind === 'snapshot'
          ? snapshot : { success: true, extra: new Map([['hidden', 'value']]) } };
      },
    } }, tabId: 7, messageType: 'TASK_COMMAND', isAllowedUrl: url => url === 'https://example.test/task',
  });
  await assert.rejects(session.send({ kind: 'snapshot' }), /snapshot reply is invalid/);
  assert.equal(session.identity().documentEpoch, undefined);
  await session.send({ kind: 'snapshot' });
  await assert.rejects(session.send({ kind: 'click', input: { ref: '@e1' } }), /outcome is unknown/);
  assert.equal(session.identity().documentEpoch, undefined);
});

test('an oversized page reply cannot establish snapshot or action success', async () => {
  let calls = 0;
  const session = createRawWebExtensionHostSession({
    api: { tabs: {
      async get() { return { url: 'https://example.test/task' }; },
      async sendMessage(_tabId, message) {
        calls++;
        return { protocolVersion: message.protocolVersion, requestId: message.requestId, ok: true,
          result: calls === 1 ? { snapshot: 'x'.repeat(PAGE_MESSAGE_MAX_BYTES),
            documentEpoch: 'document-1', documentUrl: 'https://example.test/task' } :
            calls === 2 ? { snapshot: 'button [ref=@e1]', documentEpoch: 'document-1',
              documentUrl: 'https://example.test/task' } : { success: true, note: 'x'.repeat(PAGE_MESSAGE_MAX_BYTES) } };
      },
    } }, tabId: 7, messageType: 'TASK_COMMAND', isAllowedUrl: url => url === 'https://example.test/task',
  });
  await assert.rejects(session.send({ kind: 'snapshot' }), /snapshot reply is invalid/);
  assert.equal(session.identity().documentEpoch, undefined);
  await session.send({ kind: 'snapshot' });
  await assert.rejects(session.send({ kind: 'click', input: { ref: '@e1' } }), /outcome is unknown/);
  assert.equal(session.identity().documentEpoch, undefined);
});

test('capabilities follow permission and fresh-document evidence', async () => {
  const sent = [];
  let granted = false;
  const api = {
    tabs: {
      async get() { return { url: 'https://example.test/task' }; },
      async sendMessage(_tabId, message, options) {
        sent.push({ command: message.command, options });
        return message.command.kind === 'snapshot'
          ? { ok: true, result: { snapshot: 'button "Continue" [ref=@e1]', documentEpoch: 'document-1', documentUrl: 'https://example.test/task' } }
          : { ok: true, result: { success: true } };
      },
    },
    permissions: { async contains() { return granted; } },
  };
  const session = createWebExtensionHostSession({ api, tabId: 7, messageType: 'TASK_COMMAND',
    isAllowedUrl: url => url === 'https://example.test/task', permissionOrigins: ['https://example.test/*'] });
  assert.equal((await session.capabilities())['dom.snapshot'].availability, 'needs-site-permission');
  granted = true;
  assert.equal((await session.capabilities())['dom.snapshot'].availability, 'unknown');
  const observed = await session.send({ kind: 'snapshot' });
  assert.equal(observed.result.snapshot, 'button "Continue" [ref=@e1]');
  assert.equal('documentEpoch' in observed.result, false);
  assert.equal((await session.capabilities())['dom.act'].availability, 'ready');
  await session.send({ kind: 'click', input: { ref: '@e1' } });
  assert.equal(sent[1].command.expectedDocumentEpoch, 'document-1');
  assert.deepEqual(sent.map(entry => entry.options), [{ frameId: 0 }, { frameId: 0 }]);
  assert.equal((await session.capabilities())['dom.act'].availability, 'blocked');
  await session.send({ kind: 'snapshot' });
  granted = false;
  const revoked = await session.capabilities();
  assert.equal(revoked['dom.snapshot'].availability, 'needs-site-permission');
  assert.equal(revoked['dom.act'].availability, 'needs-site-permission');
  assert.equal(session.identity().documentEpoch, undefined);
  await assert.rejects(session.send({ kind: 'click', input: { ref: '@e1' } }), /fresh snapshot/);
});

test('site permission is checked before an action even when capabilities was not queried again', async () => {
  let granted = true;
  const sent = [];
  const session = createWebExtensionHostSession({
    api: { tabs: {
      async get() { return { url: 'https://example.test/task' }; },
      async sendMessage(_tabId, message) {
        sent.push(message.command.kind);
        return message.command.kind === 'snapshot'
          ? { ok: true, result: { snapshot: 'button [ref=@e1]', documentEpoch: 'document-1', documentUrl: 'https://example.test/task' } }
          : { ok: true, result: { success: true } };
      },
    }, permissions: { async contains() { return granted; } } },
    tabId: 7, messageType: 'TASK_COMMAND', isAllowedUrl: url => url === 'https://example.test/task',
    permissionOrigins: ['https://example.test/*'],
  });
  await session.send({ kind: 'snapshot' });
  granted = false;
  await assert.rejects(session.send({ kind: 'click', input: { ref: '@e1' } }), /site permission/i);
  assert.deepEqual(sent, ['snapshot']);
  assert.equal(session.identity().documentEpoch, undefined);
});

test('a stale permission reply cannot dispatch an action after a revocation event', async () => {
  const onPermissionRemoved = browserEvent();
  let granted = true;
  let releaseOldCheck;
  let signalOldCheck;
  const oldCheckStarted = new Promise(resolve => { signalOldCheck = resolve; });
  const oldCheck = new Promise(resolve => { releaseOldCheck = resolve; });
  let holdCheck = false;
  const sent = [];
  const session = createWebExtensionHostSession({
    api: { tabs: {
      async get() { return { url: 'https://example.test/task' }; },
      async sendMessage(_tabId, message) {
        sent.push(message.command.kind);
        return { ok: true, result: { snapshot: 'button [ref=@e1]', documentEpoch: 'document-1', documentUrl: 'https://example.test/task' } };
      },
    }, permissions: { onRemoved: onPermissionRemoved,
      async contains() {
        if (holdCheck) { holdCheck = false; signalOldCheck(); return oldCheck; }
        return granted;
      } } },
    tabId: 7, messageType: 'TASK_COMMAND', isAllowedUrl: url => url === 'https://example.test/task',
    permissionOrigins: ['https://example.test/*'],
  });
  await session.send({ kind: 'snapshot' });
  holdCheck = true;
  const action = session.send({ kind: 'click', input: { ref: '@e1' } });
  await oldCheckStarted;
  granted = false;
  onPermissionRemoved.fire({ origins: ['https://example.test/*'] });
  releaseOldCheck(true);
  await assert.rejects(action, /site permission|superseded/i);
  assert.deepEqual(sent, ['snapshot']);
  assert.equal(session.identity().documentEpoch, undefined);
});

test('a task site remains usable when another declared site has no grant', async () => {
  const checked = [];
  const session = createWebExtensionHostSession({
    api: { tabs: {
      async get() { return { url: 'https://a.test/task' }; },
      async sendMessage() { return { ok: true, result: { snapshot: 'A', documentEpoch: 'a-1', documentUrl: 'https://a.test/task' } }; },
    }, permissions: { async contains(input) {
      checked.push(input.origins);
      return input.origins.length === 1 && input.origins[0] === 'https://a.test/*';
    } } },
    tabId: 7, messageType: 'TASK_COMMAND', isAllowedUrl: url => url === 'https://a.test/task',
    permissionOrigins: ['https://a.test/*', 'https://b.test/*'],
  });
  assert.equal((await session.capabilities())['dom.snapshot'].availability, 'unknown');
  assert.equal((await session.send({ kind: 'snapshot' })).result.snapshot, 'A');
  assert.deepEqual(checked, [['https://a.test/*'], ['https://a.test/*'], ['https://a.test/*']]);
});

test('a same-URL tab reload invalidates refs and an in-flight action result', async () => {
  const onUpdated = browserEvent();
  let releaseAction;
  let actionStarted;
  const started = new Promise(resolve => { actionStarted = resolve; });
  const held = new Promise(resolve => { releaseAction = resolve; });
  const session = createWebExtensionHostSession({
    api: { tabs: {
      onUpdated,
      async get() { return { url: 'https://example.test/task' }; },
      async sendMessage(_tabId, message) {
        if (message.command.kind === 'snapshot')
          return { ok: true, result: { snapshot: 'button [ref=@e1]', documentEpoch: 'document-1', documentUrl: 'https://example.test/task' } };
        actionStarted();
        return held;
      },
    } },
    tabId: 7, messageType: 'TASK_COMMAND', isAllowedUrl: url => url === 'https://example.test/task',
  });
  await session.send({ kind: 'snapshot' });
  assert.equal(onUpdated.size, 1);
  const action = session.send({ kind: 'click', input: { ref: '@e1' } });
  await started;
  onUpdated.fire(7, { status: 'loading' }, { url: 'https://example.test/task' });
  releaseAction({ ok: true, result: { success: true } });
  await assert.rejects(action, /outcome is unknown/i);
  await assert.rejects(session.send({ kind: 'click', input: { ref: '@e1' } }), /fresh snapshot/);
  await session.close();
  assert.equal(onUpdated.size, 0);
});

test('a lost action reply after reload reports unknown outcome', async () => {
  const onUpdated = browserEvent();
  const session = createWebExtensionHostSession({
    api: { tabs: { onUpdated,
      async get() { return { url: 'https://example.test/task' }; },
      async sendMessage(_tabId, message) {
        if (message.command.kind === 'snapshot')
          return { ok: true, result: { snapshot: 'button [ref=@e1]', documentEpoch: 'document-1', documentUrl: 'https://example.test/task' } };
        onUpdated.fire(7, { status: 'loading' });
        throw new Error('Could not establish connection. Receiving end does not exist.');
      },
    } }, tabId: 7, messageType: 'TASK_COMMAND', isAllowedUrl: url => url === 'https://example.test/task',
  });
  await session.send({ kind: 'snapshot' });
  await assert.rejects(session.send({ kind: 'click', input: { ref: '@e1' } }), /outcome is unknown/i);
  assert.equal(session.identity().documentEpoch, undefined);
});

test('permission removal invalidates only the session, and other-tab updates do not', async () => {
  const onUpdated = browserEvent();
  const onRemoved = browserEvent();
  const onPermissionRemoved = browserEvent();
  let granted = true;
  const session = createWebExtensionHostSession({
    api: { tabs: { onUpdated, onRemoved,
      async get() { return { url: 'https://example.test/task' }; },
      async sendMessage() { return { ok: true, result: { snapshot: 'button [ref=@e1]', documentEpoch: 'document-1', documentUrl: 'https://example.test/task' } }; },
    }, permissions: { async contains() { return granted; }, onRemoved: onPermissionRemoved } },
    tabId: 7, messageType: 'TASK_COMMAND', isAllowedUrl: url => url === 'https://example.test/task',
    permissionOrigins: ['https://example.test/*'],
  });
  await session.send({ kind: 'snapshot' });
  onUpdated.fire(8, { status: 'loading' });
  assert.equal(session.identity().documentEpoch, 'document-1');
  onPermissionRemoved.fire({ origins: ['https://other.test/*'] });
  await session.capabilities();
  assert.equal(session.identity().documentEpoch, 'document-1');
  granted = false;
  onPermissionRemoved.fire({ origins: ['https://example.test/*'] });
  await session.capabilities();
  assert.equal(session.identity().documentEpoch, undefined);
  onRemoved.fire(7);
  await assert.rejects(session.send({ kind: 'snapshot' }), /closed/);
  assert.equal(onUpdated.size, 0);
  assert.equal(onRemoved.size, 0);
  assert.equal(onPermissionRemoved.size, 0);
});

test('closing during tab binding prevents an action from being dispatched', async () => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let sent = 0;
  const session = createWebExtensionHostSession({
    api: { tabs: { async get() { await held; return { url: 'https://example.test/task' }; },
      async sendMessage() { sent++;
        return { ok: true, result: { snapshot: '', documentEpoch: 'document-1', documentUrl: 'https://example.test/task' } }; } } },
    tabId: 7, messageType: 'TASK_COMMAND', isAllowedUrl: url => url === 'https://example.test/task',
  });
  const pending = session.send({ kind: 'snapshot' });
  session.close();
  release();
  await assert.rejects(pending, /superseded before dispatch|closed/);
  assert.equal(sent, 0);
  await assert.rejects(session.send({ kind: 'snapshot' }), /closed/);
});

test('navigation uses the bound tab, rejects other destinations and requires a new document snapshot', async () => {
  let url = 'https://example.test/task/one';
  let documentUrlOverride;
  const updates = [];
  const messages = [];
  const session = createWebExtensionHostSession({
    api: { tabs: {
      async get(tabId) { assert.equal(tabId, 7); return { url }; },
      async update(tabId, properties) { updates.push({ tabId, properties }); return { url: properties.url }; },
      async sendMessage(_tabId, message) {
        messages.push(message.command);
        return message.command.kind === 'snapshot'
          ? { ok: true, result: { snapshot: 'button "Next" [ref=@e1]', documentEpoch: url,
            documentUrl: documentUrlOverride || url } }
          : { ok: true, result: { success: true } };
      },
    } },
    tabId: 7, messageType: 'TASK_COMMAND', isAllowedUrl: value => value?.startsWith('https://example.test/task/'),
  });
  assert.equal((await session.capabilities())['tab.navigate'].availability, 'ready');
  await session.send({ kind: 'snapshot' });
  assert.deepEqual(await session.send({ kind: 'goto', input: { url: 'https://example.test/task/one/../two' } }),
    { ok: true, result: { dispatched: true } });
  assert.deepEqual(updates, [{ tabId: 7, properties: { url: 'https://example.test/task/two' } }]);
  assert.equal(session.identity().documentEpoch, undefined);
  await assert.rejects(session.send({ kind: 'click', input: { ref: '@e1' } }), /fresh snapshot/);
  await assert.rejects(session.send({ kind: 'snapshot' }), /Navigation has not reached a new document/);
  url = 'https://example.test/task/two';
  documentUrlOverride = 'https://example.test/task/one';
  await assert.rejects(session.send({ kind: 'snapshot' }), /bound tab changed/);
  documentUrlOverride = undefined;
  await session.send({ kind: 'snapshot' });
  await session.send({ kind: 'click', input: { ref: '@e1' } });
  assert.equal(messages.at(-1).expectedDocumentEpoch, 'https://example.test/task/two');
  for (const target of ['https://other.test/task/two', 'javascript:alert(1)', 'file:///tmp/task',
    'https://example.test/task/%2e%2e/admin', 'https://example.test/task/%2E%2e/admin'])
    await assert.rejects(session.send({ kind: 'goto', input: { url: target } }), /outside the allowed browser scope/);
  assert.equal(updates.length, 1);
});

test('a same-document URL change during snapshot cannot return stale page evidence', async () => {
  let tabUrl = 'https://example.test/task/one';
  let stale = true;
  const session = createWebExtensionHostSession({
    api: { tabs: {
      async get() { return { url: tabUrl }; },
      async sendMessage(_tabId, message) {
        if (message.command.kind === 'snapshot') {
          const documentUrl = tabUrl;
          if (stale) { stale = false; tabUrl = 'https://example.test/task/two'; }
          return { ok: true, result: { snapshot: 'button [ref=@e1]', documentEpoch: 'same-document', documentUrl } };
        }
        return { ok: true, result: { success: true } };
      },
    } },
    tabId: 7, messageType: 'TASK_COMMAND', isAllowedUrl: value => value?.startsWith('https://example.test/task/'),
  });
  await assert.rejects(session.send({ kind: 'snapshot' }), /bound tab changed/);
  assert.equal(session.identity().documentEpoch, undefined);
  await assert.rejects(session.send({ kind: 'click', input: { ref: '@e1' } }), /fresh snapshot/);
  assert.equal((await session.send({ kind: 'snapshot' })).result.snapshot, 'button [ref=@e1]');
  assert.equal(session.identity().documentEpoch, 'same-document');
  await session.send({ kind: 'click', input: { ref: '@e1' } });
});

test('a snapshot cannot inherit permission from an earlier allowed site', async () => {
  const authorizedUrl = 'https://a.test/task';
  const unauthorizedUrl = 'https://b.test/task';
  let reads = 0;
  const checked = [];
  const session = createWebExtensionHostSession({
    api: { tabs: {
      async get() { return { url: ++reads < 3 ? authorizedUrl : unauthorizedUrl }; },
      async sendMessage() {
        return { ok: true, result: { snapshot: 'private page', documentEpoch: 'b-document', documentUrl: unauthorizedUrl } };
      },
    }, permissions: { async contains({ origins }) {
      checked.push(origins[0]);
      return origins[0] === 'https://a.test/*';
    } } },
    tabId: 7, messageType: 'TASK_COMMAND',
    isAllowedUrl: url => url === authorizedUrl || url === unauthorizedUrl,
    permissionOrigins: ['https://a.test/*', 'https://b.test/*'],
  });
  await assert.rejects(session.send({ kind: 'snapshot' }), /bound tab changed/);
  assert.equal(session.identity().documentEpoch, undefined);
  await assert.rejects(session.send({ kind: 'snapshot' }), /site permission is not granted/i);
  assert.ok(checked.includes('https://b.test/*'));
});

test('a superseded navigation does not update the tab', async () => {
  let release;
  let reads = 0;
  const held = new Promise(resolve => { release = resolve; });
  const updates = [];
  const session = createWebExtensionHostSession({
    api: { tabs: {
      async get() { if (++reads === 1) await held; return { url: 'https://example.test/task/one' }; },
      async update(tabId, properties) { updates.push({ tabId, properties }); return { url: properties.url }; },
      async sendMessage() { return { ok: true, result: { snapshot: 'current', documentEpoch: 'new', documentUrl: 'https://example.test/task/one' } }; },
    } },
    tabId: 7, messageType: 'TASK_COMMAND', isAllowedUrl: value => value?.startsWith('https://example.test/task/'),
  });
  const old = session.send({ kind: 'goto', input: { url: 'https://example.test/task/two' } });
  await session.send({ kind: 'snapshot' });
  release();
  await assert.rejects(old, /superseded before dispatch/);
  assert.deepEqual(updates, []);
  assert.equal(session.identity().documentEpoch, 'new');
});

test('closing after navigation dispatch rejects a late success reply', async () => {
  let releaseUpdate;
  let updateStarted;
  const started = new Promise(resolve => { updateStarted = resolve; });
  const held = new Promise(resolve => { releaseUpdate = resolve; });
  const updates = [];
  const session = createWebExtensionHostSession({
    api: { tabs: {
      async get() { return { url: 'https://example.test/task/one' }; },
      async update(tabId, properties) { updates.push({ tabId, properties }); updateStarted(); await held;
        return { url: properties.url }; },
      async sendMessage() { throw new Error('No page command expected.'); },
    } },
    tabId: 7, messageType: 'TASK_COMMAND', isAllowedUrl: value => value?.startsWith('https://example.test/task/'),
  });
  const pending = session.send({ kind: 'goto', input: { url: 'https://example.test/task/two' } });
  await started;
  session.close();
  releaseUpdate();
  await assert.rejects(pending, /closed after navigation dispatch; the page outcome is unknown/);
  assert.deepEqual(updates, [{ tabId: 7, properties: { url: 'https://example.test/task/two' } }]);
  assert.equal(session.identity().documentEpoch, undefined);
});

test('debugger screenshot targets the bound tab and clears old refs', async () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2cAAAAASUVORK5CYII=';
  const calls = [];
  const target = { tabId: 7 };
  const api = {
    tabs: {
      async get() { return { url: 'https://example.test/task' }; },
      async sendMessage() { return { ok: true, result: { snapshot: 'button [ref=@e1]', documentEpoch: 'document-1', documentUrl: 'https://example.test/task' } }; },
    },
    debugger: {
      async attach(input, version) { assert.deepEqual(input, target); assert.equal(version, '1.3'); calls.push('attach'); },
      async sendCommand(input, method, params) {
        assert.deepEqual(input, target);
        calls.push(method);
        if (method === 'Page.getFrameTree') return { frameTree: { frame: {
          id: 'frame-1', loaderId: 'loader-1', url: 'https://example.test/task' } } };
        if (method === 'Page.captureScreenshot') {
          assert.deepEqual(params, { format: 'png', fromSurface: true });
          return { data: png };
        }
        return {};
      },
      async detach(input) { assert.deepEqual(input, target); calls.push('detach'); },
    },
  };
  const session = createWebExtensionHostSession({ api, tabId: 7, messageType: 'TASK_COMMAND',
    isAllowedUrl: url => url === 'https://example.test/task' });
  assert.equal((await session.capabilities())['tab.screenshot'].source, 'debugger');
  await session.send({ kind: 'snapshot' });
  assert.deepEqual(await session.send({ kind: 'screenshot' }),
    { ok: true, result: { success: true, imageDataUrl: `data:image/png;base64,${png}` } });
  assert.deepEqual(calls, ['attach', 'Page.enable', 'Page.getFrameTree', 'Page.captureScreenshot',
    'Page.getFrameTree', 'detach']);
  await assert.rejects(session.send({ kind: 'click', input: { ref: '@e1' } }), /fresh snapshot/);
  await assert.rejects(session.send({ kind: 'screenshot', input: { fullPage: true } }), /does not support fullPage/);
});

test('a revoked site permission stops debugger commands before pixel capture', async () => {
  const onPermissionRemoved = browserEvent();
  let granted = true;
  let releaseEnable;
  let signalEnable;
  const enableStarted = new Promise(resolve => { signalEnable = resolve; });
  const enableReply = new Promise(resolve => { releaseEnable = resolve; });
  const calls = [];
  const session = createWebExtensionHostSession({
    api: { tabs: {
      async get() { return { url: 'https://example.test/task' }; },
      async sendMessage() { throw new Error('No page command expected.'); },
    }, permissions: { onRemoved: onPermissionRemoved, async contains() { return granted; } },
    debugger: {
      async attach() { calls.push('attach'); },
      async sendCommand(_target, method) {
        calls.push(method);
        if (method === 'Page.enable') { signalEnable(); return enableReply; }
        throw new Error('A debugger command ran after permission removal.');
      },
      async detach() { calls.push('detach'); },
    } },
    tabId: 7, messageType: 'TASK_COMMAND', isAllowedUrl: url => url === 'https://example.test/task',
    permissionOrigins: ['https://example.test/*'],
  });
  const capture = session.send({ kind: 'screenshot' });
  await enableStarted;
  granted = false;
  onPermissionRemoved.fire({ origins: ['https://example.test/*'] });
  releaseEnable({});
  await assert.rejects(capture, /site permission|superseded|cancelled/i);
  assert.deepEqual(calls, ['attach', 'Page.enable', 'detach']);
});

test('a screenshot timeout waiting for permission cannot send a debugger command', async t => {
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) =>
    realSetTimeout(callback, delay === 20_000 ? 10 : delay, ...args));
  let checks = 0;
  let releaseCheck;
  let signalCheck;
  const checking = new Promise(resolve => { signalCheck = resolve; });
  const heldCheck = new Promise(resolve => { releaseCheck = resolve; });
  const calls = [];
  const session = createWebExtensionHostSession({
    api: { tabs: {
      async get() { return { url: 'https://example.test/task' }; },
      async sendMessage() { throw new Error('No page command expected.'); },
    }, permissions: { async contains() {
      if (++checks === 2) { signalCheck(); return heldCheck; }
      return true;
    } }, debugger: {
      async attach() { calls.push('attach'); },
      async sendCommand(_target, method) { calls.push(method); return {}; },
      async detach() { calls.push('detach'); },
    } },
    tabId: 7, messageType: 'TASK_COMMAND', isAllowedUrl: url => url === 'https://example.test/task',
    permissionOrigins: ['https://example.test/*'],
  });
  const capture = session.send({ kind: 'screenshot' });
  await checking;
  await assert.rejects(capture, /timed out/i);
  releaseCheck(true);
  await Promise.resolve();
  assert.deepEqual(calls, ['attach', 'detach']);
});

test('debugger screenshot discards pixels when the bound document changes', async () => {
  let loaderId = 'loader-1';
  let detached = 0;
  const session = createWebExtensionHostSession({
    api: {
      tabs: { async get() { return { url: 'https://example.test/task' }; },
        async sendMessage() { throw new Error('No page command expected.'); } },
      debugger: {
        async attach(target) { assert.deepEqual(target, { tabId: 7 }); },
        async sendCommand(_target, method) {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: {
            id: 'frame-1', loaderId, url: 'https://example.test/task' } } };
          if (method === 'Page.captureScreenshot') {
            loaderId = 'loader-2';
            return { data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB' };
          }
          return {};
        },
        async detach() { detached++; },
      },
    },
    tabId: 7, messageType: 'TASK_COMMAND', isAllowedUrl: url => url === 'https://example.test/task',
  });
  await assert.rejects(session.send({ kind: 'screenshot' }), /document changed during screenshot capture/);
  assert.equal(detached, 1);
});

test('hosts without a targeted screenshot driver report the feature as unsupported', async () => {
  const session = createWebExtensionHostSession({
    api: { tabs: { async get() { return { url: 'https://example.test/task' }; },
      async sendMessage() { throw new Error('No page command expected.'); } } },
    tabId: 7, messageType: 'TASK_COMMAND', isAllowedUrl: url => url === 'https://example.test/task',
  });
  assert.equal((await session.capabilities())['tab.screenshot'].availability, 'unsupported');
  await assert.rejects(session.send({ kind: 'screenshot' }), /tab-targeted screenshot is unavailable/);
});

test('cancelling a held debugger screenshot detaches promptly and rejects its late result', async () => {
  let captureStarted;
  const started = new Promise(resolve => { captureStarted = resolve; });
  let detachCount = 0;
  const session = createWebExtensionHostSession({
    api: {
      tabs: { async get() { return { url: 'https://example.test/task' }; },
        async sendMessage() { return { ok: true, result: { snapshot: 'current', documentEpoch: 'new', documentUrl: 'https://example.test/task' } }; } },
      debugger: {
        async attach() {},
        async sendCommand(_target, method) {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: {
            id: 'frame-1', loaderId: 'loader-1', url: 'https://example.test/task' } } };
          if (method === 'Page.captureScreenshot') {
            captureStarted();
            return new Promise(() => {});
          }
          return {};
        },
        async detach() { detachCount++; },
      },
    }, tabId: 7, messageType: 'TASK_COMMAND', isAllowedUrl: url => url === 'https://example.test/task',
  });
  const pending = session.send({ kind: 'screenshot' });
  await started;
  await session.cancelPending();
  await assert.rejects(pending, /Browser screenshot cancelled/);
  assert.equal(detachCount, 1);
  assert.equal(session.identity().documentEpoch, undefined);
  assert.equal((await session.send({ kind: 'snapshot' })).result.snapshot, 'current');
});

test('a cancelled late debugger attach keeps the target reserved until detach finishes', async () => {
  let releaseAttach;
  let attachStarted;
  let cleanupDone;
  const started = new Promise(resolve => { attachStarted = resolve; });
  const cleanup = new Promise(resolve => { cleanupDone = resolve; });
  const held = new Promise(resolve => { releaseAttach = resolve; });
  let attachments = 0;
  let detachments = 0;
  const session = createWebExtensionHostSession({
    api: {
      tabs: { async get() { return { url: 'https://example.test/task' }; },
        async sendMessage() { throw new Error('No page command expected.'); } },
      debugger: {
        async attach() { attachments++; if (attachments === 1) { attachStarted(); await held; } },
        async sendCommand(_target, method) {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: {
            id: 'frame-1', loaderId: 'loader-1', url: 'https://example.test/task' } } };
          if (method === 'Page.captureScreenshot') return { data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB' };
          return {};
        },
        async detach() { detachments++; if (detachments === 1) cleanupDone(); },
      },
    }, tabId: 7, messageType: 'TASK_COMMAND', isAllowedUrl: url => url === 'https://example.test/task',
  });
  const old = session.send({ kind: 'screenshot' });
  await started;
  await session.cancelPending();
  await assert.rejects(old, /Browser screenshot cancelled/);
  await assert.rejects(session.send({ kind: 'screenshot' }), /still active/);
  assert.equal(attachments, 1);
  releaseAttach();
  await cleanup;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(detachments, 1);
  assert.equal((await session.send({ kind: 'screenshot' })).result.success, true);
  assert.equal(attachments, 2);
  assert.equal(detachments, 2);
});
