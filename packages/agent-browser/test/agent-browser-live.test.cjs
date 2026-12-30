const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { createAgentBrowserTransport } = require('@joyally/agent-browser/agent-browser');

test('the direct adapter observes and acts in a real local Chrome session',
  { skip: !process.env.KOKO_AGENT_BROWSER_BIN }, async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(`<!doctype html><title>Koko browser smoke</title>
        <p role="status">Pending</p><button>Complete task</button>
        <script>document.querySelector('button').onclick = () => {
          document.querySelector('[role="status"]').textContent = 'KOKO-DEMO-OK';
          document.querySelector('button').disabled = true;
        };</script>`);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const transport = createAgentBrowserTransport({ allowedOrigins: [origin],
      binary: process.env.KOKO_AGENT_BROWSER_BIN, engine: 'chrome' });
    try {
      await transport.execute('goto', { url: origin });
      const before = (await transport.snapshot({ view: 'interactive' })).snapshot;
      const ref = before.match(/button "Complete task"[^\n]*\bref=(e\d+)/)?.[1];
      assert.ok(ref, 'real browser snapshot must expose the action ref');
      await transport.execute('click', { ref: `@${ref}` });
      await assert.rejects(() => transport.execute('click', { ref: `@${ref}` }), /new browser snapshot/);
      const after = (await transport.snapshot({ view: 'full' })).snapshot;
      assert.match(after, /KOKO-DEMO-OK/);
      assert.match(after, /disabled/);
      assert.match((await transport.execute('screenshot', {})).imageDataUrl, /^data:image\/png;base64,/);
    } finally {
      try { await transport.close(); }
      finally { await new Promise(resolve => server.close(resolve)); }
    }
  });
