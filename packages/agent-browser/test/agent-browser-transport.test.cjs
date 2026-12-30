const { test } = require('node:test');
const assert = require('node:assert/strict');
const { writeFile, mkdtemp, chmod, readFile, rm, access } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createBrowserAgent, createBrowserTools } = require('@joyally/agent-browser');
const { createAgentBrowserTransport, parseAgentBrowserOutput } = require('@joyally/agent-browser/agent-browser');

test('agent-browser JSON envelopes are validated', () => {
  assert.deepEqual(parseAgentBrowserOutput('{"success":true,"data":{"url":"https://example.com"}}'),
    { success: true, data: { url: 'https://example.com' } });
  assert.throws(() => parseAgentBrowserOutput('not JSON'), /did not return JSON/);
  assert.throws(() => parseAgentBrowserOutput('{}'), /invalid response envelope/);
});

test('one direct browser session maps semantic tools and requires a new snapshot after actions', async () => {
  let currentUrl = 'about:blank';
  const calls = [];
  const transport = createAgentBrowserTransport({ session: 'koko-test', allowedOrigins: ['https://example.com'],
    async invoke(args) {
      calls.push(args);
      if (args[0] === 'open') currentUrl = args[1];
      if (args[0] === 'get') return { success: true, data: { url: currentUrl } };
      if (args[0] === 'snapshot') return { success: true, data: { snapshot: '- button "Continue" [ref=e1]' } };
      if (args[0] === 'screenshot') await writeFile(args.at(-1), Buffer.from('89504e470d0a1a0a', 'hex'));
      return { success: true, data: { ok: true } };
    },
  });
  await assert.rejects(() => transport.snapshot({}), /Open an allowed URL/);
  await assert.rejects(() => transport.execute('goto', { url: 'https://other.example/' }), /outside this task/);
  await transport.execute('goto', { url: 'https://example.com/start' });
  assert.match((await transport.snapshot({ view: 'interactive', scope: '#main', maxDepth: 3 })).snapshot, /Continue/);
  await transport.execute('click', { ref: '@e1' });
  await assert.rejects(() => transport.execute('click', { ref: '@e1' }), /new browser snapshot/);
  await transport.snapshot({});
  await transport.execute('type', { ref: '@e1', text: '--json' });
  await transport.snapshot({});
  await transport.execute('select', { ref: '@e1', label: 'English' });
  await transport.snapshot({});
  const screenshot = await transport.execute('screenshot', { fullPage: true });
  assert.match(screenshot.imageDataUrl, /^data:image\/png;base64,/);
  await transport.close();
  const semanticCalls = calls.filter(call => ['open', 'snapshot', 'click', 'fill', 'select', 'screenshot', 'close'].includes(call[0]));
  assert.deepEqual(semanticCalls.filter(call => call[0] !== 'screenshot'), [
    ['open', 'https://example.com/start'], ['snapshot', '-i', '-d', '3', '-s', '#main'], ['click', '@e1'],
    ['snapshot'], ['fill', '@e1', '--', '--json'], ['snapshot'], ['select', '@e1', '--by', 'label', '--', 'English'],
    ['snapshot'], ['close'],
  ]);
  assert.deepEqual(semanticCalls.find(call => call[0] === 'screenshot').slice(0, 2), ['screenshot', '--full']);
});

test('direct browser driver rejects a redirect outside the task origin', async () => {
  let currentUrl = 'https://example.com/start';
  const transport = createAgentBrowserTransport({ session: 'koko-redirect', allowedOrigins: ['https://example.com'],
    async invoke(args) {
      if (args[0] === 'get') return { success: true, data: { url: currentUrl } };
      if (args[0] === 'snapshot') return { success: true, data: { snapshot: '- link "Next" [ref=e1]' } };
      if (args[0] === 'click') currentUrl = 'https://other.example/';
      return { success: true, data: {} };
    },
  });
  await transport.execute('goto', { url: 'https://example.com/start' });
  await transport.snapshot({});
  await assert.rejects(() => transport.execute('click', { ref: '@e1' }), /outside this task/);
  await assert.rejects(() => transport.snapshot({}), /outside this task/);
});

test('direct tools omit pagination and index selection that the CLI cannot run', () => {
  const direct = createAgentBrowserTransport({ allowedOrigins: ['https://example.com'],
    async invoke() { throw new Error('No command expected.'); } });
  const tools = createBrowserTools(direct);
  assert.equal(tools.browser_snapshot.inputSchema.safeParse({ offset: 1 }).success, false);
  assert.equal(tools.browser_snapshot.inputSchema.safeParse({ cursor: 'next' }).success, false);
  assert.equal(tools.browser_select.inputSchema.safeParse({ ref: '@e1', index: 0 }).success, false);
  assert.equal(tools.browser_select.inputSchema.safeParse({ ref: '@e1', label: 'English' }).success, true);
});

test('a host without targeted screenshots does not offer that tool to Mastra', () => {
  const tools = createBrowserTools({ capabilities: { screenshot: false },
    async snapshot() { throw new Error('No command expected.'); },
    async execute() { throw new Error('No command expected.'); } });
  assert.equal(Object.hasOwn(tools, 'browser_screenshot'), false);
  assert.equal(Object.hasOwn(tools, 'browser_snapshot'), true);
});

test('a cross-origin navigation during snapshot is rejected before returning content', async () => {
  let currentUrl = 'https://example.com/start';
  let captures = 0;
  const transport = createAgentBrowserTransport({ allowedOrigins: ['https://example.com'],
    async invoke(args) {
      if (args[0] === 'get') return { success: true, data: { url: currentUrl } };
      if (args[0] === 'snapshot') {
        if (captures++ === 0) return { success: true, data: { origin: currentUrl, snapshot: '- button "Old" [ref=e1]' } };
        currentUrl = 'https://other.example/';
        return { success: true, data: { origin: 'https://other.example', snapshot: 'private page content' } };
      }
      return { success: true, data: {} };
    },
  });
  await transport.execute('goto', { url: 'https://example.com/start' });
  await transport.snapshot({});
  await assert.rejects(() => transport.snapshot({}), /outside this task/);
  currentUrl = 'https://example.com/start';
  await assert.rejects(() => transport.execute('click', { ref: '@e1' }), /new browser snapshot/);
});

test('a page that leaves the task origin cannot receive a new action', async () => {
  let currentUrl = 'https://example.com/start';
  let scrolls = 0;
  const transport = createAgentBrowserTransport({ allowedOrigins: ['https://example.com'],
    async invoke(args) {
      if (args[0] === 'get') return { success: true, data: { url: currentUrl } };
      if (args[0] === 'snapshot') return { success: true, data: { snapshot: '- main "Page"' } };
      if (args[0] === 'scroll') scrolls++;
      return { success: true, data: {} };
    },
  });
  await transport.execute('goto', { url: 'https://example.com/start' });
  await transport.snapshot({});
  currentUrl = 'https://other.example/';
  await assert.rejects(() => transport.execute('scroll', { direction: 'down', amount: 300 }), /outside this task/);
  assert.equal(scrolls, 0);
});

test('an interrupted page action has unknown outcome and forces re-observation', async () => {
  const transport = createAgentBrowserTransport({ allowedOrigins: ['https://example.com'],
    async invoke(args, signal) {
      if (args[0] === 'get') return { success: true, data: { url: 'https://example.com/task' } };
      if (args[0] === 'snapshot') return { success: true, data: { snapshot: '- button "Go" [ref=e1]' } };
      if (args[0] === 'click') return new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      return { success: true, data: {} };
    },
  });
  await transport.execute('goto', { url: 'https://example.com/task' });
  await transport.snapshot({});
  const controller = new AbortController();
  const action = transport.execute('click', { ref: '@e1' }, { signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort(new Error('User cancelled.'));
  await assert.rejects(action, error => error.resultUnknown === true && error.action === 'click');
  await assert.rejects(() => transport.execute('click', { ref: '@e1' }), /new browser snapshot/);
  await transport.snapshot({});
});

test('the package Agent uses the direct transport without a second model loop', async () => {
  const calls = [];
  const transport = createAgentBrowserTransport({ session: 'koko-mastra-test', allowedOrigins: ['https://example.com'],
    async invoke(args) {
      calls.push(args[0]);
      if (args[0] === 'get') return { success: true, data: { url: 'https://example.com/task' } };
      if (args[0] === 'snapshot') return { success: true, data: { snapshot: '- button "Continue" [ref=e1]' } };
      return { success: true, data: {} };
    },
  });
  let step = 0;
  const responses = [
    ['browser_snapshot', '{}'], ['browser_click', '{"ref":"@e1"}'], ['browser_snapshot', '{}'],
  ];
  const model = { specificationVersion: 'v2', provider: 'koko-test', modelId: 'fixture', supportedUrls: {},
    async doGenerate() {
      const next = responses[step++];
      return { content: next ? [{ type: 'tool-call', toolCallId: `call-${step}`, toolName: next[0], input: next[1] }]
        : [{ type: 'text', text: 'Observed the result.' }], finishReason: next ? 'tool-calls' : 'stop',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, warnings: [] };
    },
  };
  await transport.execute('goto', { url: 'https://example.com/task' });
  const result = await createBrowserAgent({ model, transport }).generate('Click Continue and read again.', { maxSteps: 5 });
  assert.equal(result.text, 'Observed the result.');
  assert.deepEqual(calls.filter(name => name !== 'get'), ['open', 'snapshot', 'click', 'snapshot']);
  await transport.close();
});

test('default executor invokes a JSON CLI with an isolated session', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'koko-agent-browser-cli-'));
  const binary = join(folder, 'fake-agent-browser');
  const log = join(folder, 'calls.jsonl');
  await writeFile(binary, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ cdp: process.env.AGENT_BROWSER_CDP || null }) + '\\n');
const command = args.find(value => ['open', 'get', 'snapshot', 'click', 'close'].includes(value));
process.stdout.write(JSON.stringify({ success: true, data: command === 'get' ? { url: 'https://example.com/task' }
  : command === 'snapshot' ? { snapshot: '- button "Continue" [ref=e1]' } : {} }));
`);
  await chmod(binary, 0o700);
  const previousCdp = process.env.AGENT_BROWSER_CDP;
  process.env.AGENT_BROWSER_CDP = '9222';
  try {
    const transport = createAgentBrowserTransport({ binary, session: 'koko-process-test',
      engine: 'firefox', allowedOrigins: ['https://example.com'] });
    await transport.execute('goto', { url: 'https://example.com/task' });
    assert.match((await transport.snapshot({})).snapshot, /Continue/);
    await transport.execute('click', { ref: '@e1' });
    await transport.close();
    const lines = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const calls = lines.filter(line => Array.isArray(line));
    assert.deepEqual(lines.filter(line => !Array.isArray(line)), Array.from({ length: 9 }, () => ({ cdp: null })));
    assert.deepEqual(calls.map(args => [args[0], args[2], args[3], args[4], args[5], args[6]]),
      Array.from({ length: 9 }, () => ['--config', '--session', 'koko-process-test', '--json', '--engine', 'firefox']));
    assert.deepEqual(calls.map(args => args[7]), ['open', 'get', 'get', 'snapshot', 'get', 'get', 'click', 'get', 'close']);
    await assert.rejects(() => access(calls[0][1]));
  } finally {
    if (previousCdp === undefined) delete process.env.AGENT_BROWSER_CDP;
    else process.env.AGENT_BROWSER_CDP = previousCdp;
    await rm(folder, { recursive: true, force: true });
  }
});
