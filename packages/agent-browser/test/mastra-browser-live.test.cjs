const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { constants } = require('node:fs');
const { access, mkdtemp, readFile, rm } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { createBrowserAgent } = require('@joyally/agent-browser');
const { createMastraBrowserTransport } = require('@joyally/agent-browser/mastra-browser');

const executablePath = process.env.KOKO_MASTRA_CHROME;

test('CDP discovery rejects an empty endpoint before browser attachment', async () => {
  const routes = [];
  const fixture = createServer((request, response) => {
    routes.push(request.url);
    response.writeHead(200, { 'content-type': 'application/json' }).end('[]');
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${fixture.address().port}`;
  const transport = createMastraBrowserTransport({ cdpUrl: origin, allowedOrigins: [origin] });
  try {
    await assert.rejects(transport.execute('goto', { url: origin }), /exactly one existing task page/);
    assert.deepEqual(routes, ['/json/list']);
  } finally {
    try { await transport.close(); }
    finally { await new Promise(resolve => fixture.close(resolve)); }
  }
});

async function readCdpPort(chrome, profile) {
  for (let attempt = 0; attempt < 100 && chrome.exitCode === null; attempt += 1) {
    const port = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0];
    if (/^\d+$/.test(port)) return port;
    await delay(50);
  }
  throw new Error('The installed Chrome did not open the test CDP endpoint.');
}

test('Mastra AgentBrowser operates the dedicated Chrome tab through Koko tools',
  { skip: !executablePath, timeout: 35_000 }, async () => {
    await access(executablePath, constants.X_OK);
    let completed = 0;
    let frameLoaded = false;
    const outside = createServer((_request, response) => response.end('<p>Unapproved document</p>'));
    await new Promise(resolve => outside.listen(0, '127.0.0.1', resolve));
    const outsideOrigin = `http://127.0.0.1:${outside.address().port}`;
    const fixture = createServer((request, response) => {
      if (request.url === '/complete' && request.method === 'POST') {
        completed += 1;
        return response.writeHead(204).end();
      }
      if (request.url === '/unapproved-frame') {
        return response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          .end(`<iframe src="${outsideOrigin}/" onload="fetch('/frame-ready')"></iframe>`);
      }
      if (request.url === '/frame-ready') {
        frameLoaded = true;
        return response.writeHead(204).end();
      }
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html>
        <title>Koko Mastra Browser Test</title>
        <button>Complete task</button><p role="status">Pending</p>
        <script>document.querySelector('button').onclick = async () => {
          await fetch('/complete', { method: 'POST' });
          document.querySelector('[role="status"]').textContent = 'KOKO-MASTRA-OK';
        };</script>`);
    });
    await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
    const profile = await mkdtemp(join(tmpdir(), 'koko-mastra-chrome-'));
    const chrome = spawn(executablePath, ['--headless=new', '--no-first-run', '--no-default-browser-check',
      '--disable-background-networking', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
    let transport;
    try {
      const endpoint = `http://127.0.0.1:${await readCdpPort(chrome, profile)}`;
      const origin = `http://127.0.0.1:${fixture.address().port}`;
      const [initial] = await (await fetch(`${endpoint}/json/list`)).json();
      transport = createMastraBrowserTransport({ cdpUrl: endpoint, allowedOrigins: [origin] });
      await assert.rejects(transport.execute('goto', { url: 'https://example.com' }), /outside this task/);
      await transport.execute('goto', { url: origin });
      const first = await transport.snapshot({ view: 'interactive' });
      const ref = first.snapshot.match(/button "Complete task"[^\n]*\bref=(e\d+)/)?.[1];
      assert.ok(ref, first.snapshot);
      const second = await transport.snapshot({ view: 'interactive' });
      assert.doesNotMatch(second.snapshot, new RegExp(`\\[ref=${ref}\\]`));
      await assert.rejects(transport.execute('click', { ref: `@${ref}` }), /fresh @e/);
      let step = 0;
      const model = { specificationVersion: 'v2', provider: 'koko-test', modelId: 'fixture', supportedUrls: {},
        async doGenerate({ prompt }) {
          step += 1;
          const content = [];
          if (step === 1) content.push({ type: 'tool-call', toolCallId: 'snapshot', toolName: 'browser_snapshot', input: '{}' });
          if (step === 2) {
            const snapshot = prompt.find(message => message.role === 'tool')?.content[0]?.output?.value?.snapshot;
            const freshRef = snapshot?.match(/Complete task[^\n]*?\[ref=(e\d+)\]/)?.[1];
            assert.ok(freshRef, 'The action must use a ref delivered by the Agent snapshot tool.');
            content.push({ type: 'tool-call', toolCallId: 'click', toolName: 'browser_click', input: JSON.stringify({ ref: `@${freshRef}` }) });
          }
          if (step === 3) content.push({ type: 'text', text: 'Fixture action complete.' });
          return { content, finishReason: step < 3 ? 'tool-calls' : 'stop', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, warnings: [] };
        },
      };
      const result = await createBrowserAgent({ model, transport }).generate('Read the page and click Complete task.', { maxSteps: 3 });
      assert.equal(result.text, 'Fixture action complete.');
      await assert.rejects(transport.execute('click', { ref: `@${ref}` }), /new browser snapshot/);
      let snapshot;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        snapshot = (await transport.snapshot({ view: 'full' })).snapshot;
        if (snapshot.includes('KOKO-MASTRA-OK')) break;
        await delay(100);
      }
      assert.match(snapshot, /KOKO-MASTRA-OK/);
      assert.equal(completed, 1);
      assert.match((await transport.execute('screenshot', {})).imageDataUrl, /^data:image\/png;base64,/);
      const extra = await fetch(`${endpoint}/json/new?about:blank`, { method: 'PUT' });
      assert.ok(extra.ok);
      const { id: extraId } = await extra.json();
      let extraPageError;
      for (let attempt = 0; attempt < 20 && !extraPageError; attempt += 1) {
        try { await transport.snapshot({ view: 'full' }); }
        catch (error) { extraPageError = error; }
        if (!extraPageError) await delay(100);
      }
      assert.match(extraPageError?.message ?? '', /original dedicated task page/);
      assert.ok((await fetch(`${endpoint}/json/close/${encodeURIComponent(extraId)}`)).ok);
      await transport.close();
      transport = createMastraBrowserTransport({ cdpUrl: endpoint, allowedOrigins: [origin] });
      await transport.execute('goto', { url: `${origin}/unapproved-frame` }).catch(error => {
        assert.match(error.message, /outside this task/);
      });
      for (let attempt = 0; attempt < 20 && !frameLoaded; attempt += 1) await delay(100);
      assert.ok(frameLoaded, 'The embedded page must be loaded before testing the read gate.');
      await assert.rejects(transport.snapshot({}), /outside this task/);
      await assert.rejects(transport.execute('screenshot', {}), /outside this task/);
      await transport.close();
      transport = undefined;
      const tabs = await (await fetch(`${endpoint}/json/list`)).json();
      assert.ok(tabs.some(tab => tab.id === initial.id), 'Disconnect must preserve the host-owned page.');
    } finally {
      try { await transport?.close(); }
      finally {
        if (chrome.pid && chrome.exitCode === null) {
          const exited = once(chrome, 'exit');
          chrome.kill();
          await exited;
        }
        await rm(profile, { recursive: true, force: true });
        await new Promise(resolve => fixture.close(resolve));
        await new Promise(resolve => outside.close(resolve));
      }
    }
  });
