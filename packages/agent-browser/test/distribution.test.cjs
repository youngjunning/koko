const { test } = require('node:test');
const assert = require('node:assert/strict');

const packageName = '@joyally/agent-browser';

test('the Node package exposes the Mastra Agent and agent-browser transport', () => {
  const agent = require(packageName);
  const mastra = require(`${packageName}/mastra`);
  const transport = require(`${packageName}/agent-browser`);
  const mastraBrowser = require(`${packageName}/mastra-browser`);
  assert.equal(typeof agent.createBrowserAgent, 'function');
  assert.equal(mastra.createBrowserAgent, agent.createBrowserAgent);
  assert.equal(typeof transport.createAgentBrowserTransport, 'function');
  assert.equal(typeof mastraBrowser.createMastraBrowserTransport, 'function');
  assert.equal(mastra.createChromeExtensionAgent, undefined);
  assert.equal(mastra.createChromeExtensionTools, undefined);
  for (const subpath of ['dom', 'navigation', 'iife/dom.js', 'iife/navigation.js', 'runtime', 'browser-tools',
    'iife/runtime.js', 'web-extension', 'esm/web-extension.mjs']) {
    assert.throws(() => require.resolve(`${packageName}/${subpath}`), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
  }
});
