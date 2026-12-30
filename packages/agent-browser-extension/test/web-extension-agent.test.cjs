const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { transformSync } = require('esbuild');
const { z } = require('zod');

const artifact = require('node:path').join(__dirname, '../dist/agent.mjs');
const { code } = transformSync(readFileSync(artifact, 'utf8'), { format: 'iife', globalName: 'Koko' });
const sandbox = {
  AbortController, AbortSignal, Event, EventTarget, ReadableStream, TransformStream,
  TextEncoder, TextDecoder, URL, URLSearchParams, Headers, Request, Response,
  FormData, Blob, crypto, setTimeout, clearTimeout, structuredClone, console,
};
runInNewContext(code, sandbox, { contextCodeGeneration: { strings: false, wasm: false } });
const { createBrowserExtensionAgent } = sandbox.Koko;

test('the standalone package exports its Agent for ESM and CommonJS callers', async () => {
  const path = '@joyally/agent-browser-extension/agent';
  for (const entry of [await import(path), require(path)]) {
    assert.equal(typeof entry.createBrowserExtensionAgent, 'function');
    assert.equal(entry.createBrowserAgent, entry.createBrowserExtensionAgent);
  }
});

function model(responses) {
  const prompts = [];
  return {
    specificationVersion: 'v3', provider: 'fixture', modelId: 'fixture', supportedUrls: {}, prompts,
    async doGenerate({ prompt }) {
      const content = responses[prompts.length];
      prompts.push(prompt);
      assert.ok(content, 'agent requested an unexpected model turn');
      return {
        content,
        finishReason: { unified: content.some(part => part.type === 'tool-call') ? 'tool-calls' : 'stop' },
        usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
        warnings: [],
      };
    },
  };
}

const call = (toolName, toolCallId, input = {}) => ({ type: 'tool-call', toolName, toolCallId, input: JSON.stringify(input) });

test('the WebExtension artifact passes the host Skill to the model and reports page evidence', async () => {
  const fixture = model([
    [call('browser_snapshot', '1')],
    [call('browser_click', '2', { ref: '@e3' })],
    [call('browser_snapshot', '3')],
    [call('report_result', '4', { evidence: 'KOKO-VERIFIED' })],
    [{ type: 'text', text: 'Demo completed.' }],
  ]);
  let clicked = false;
  let reads = 0;
  let report;
  const skill = '# Verify the fixture\nAfter the click, read the page again and call report_result with the evidence.';
  const agent = createBrowserExtensionAgent({
    model: fixture,
    instructions: skill,
    maxSteps: 5,
    taskTools: {
      report_result: {
        description: 'Report evidence observed on the current page.',
        inputSchema: z.object({ evidence: z.string() }),
        execute: async ({ evidence }) => {
          report = evidence;
          return { accepted: true };
        },
      },
    },
    transport: {
      capabilities: { screenshot: false },
      async snapshot() {
        reads++;
        return { snapshot: clicked ? 'KOKO-VERIFIED' : 'button [ref=@e3]' };
      },
      async execute(action, input) {
        assert.equal(action, 'click');
        assert.equal(input.ref, '@e3');
        assert.equal(clicked, false);
        clicked = true;
        return { success: true };
      },
    },
  });
  const result = await agent.generate({ prompt: 'Click the fixture and observe the outcome.' });
  assert.equal(result.text, 'Demo completed.');
  assert.equal(reads, 2);
  assert.equal(clicked, true);
  assert.ok(fixture.prompts[0][0].content.includes(skill));
  const snapshotMessage = fixture.prompts[3].at(-1);
  assert.equal(snapshotMessage.role, 'tool');
  assert.equal(snapshotMessage.content[0].output.value.snapshot, 'KOKO-VERIFIED');
  assert.equal(report, 'KOKO-VERIFIED');
});

test('loadSkill exposes a catalog, reads the approved Skill lazily and rejects unknown names', async () => {
  const fixture = model([
    [call('loadSkill', 'unknown', { name: '../unlisted' }), call('loadSkill', 'approved', { name: 'verify-page' })],
    [{ type: 'text', text: 'Skill read.' }],
  ]);
  const skillBody = '# Verification\nRead the page after clicking the confirmation.';
  let loads = 0;
  const controller = new AbortController();
  const agent = createBrowserExtensionAgent({
    model: fixture,
    transport: {
      async snapshot() { assert.fail('unexpected snapshot'); },
      async execute() { assert.fail('unexpected browser action'); },
    },
    skills: [{
      name: 'verify-page',
      description: 'Verify a result on the task page.',
      async load({ signal }) {
        assert.ok(signal);
        assert.equal(signal.aborted, false);
        loads++;
        return skillBody;
      },
    }],
  });
  assert.equal(loads, 0);

  await agent.generate({ prompt: 'Load the page verification Skill.', abortSignal: controller.signal });
  assert.equal(loads, 1);
  const system = fixture.prompts[0][0].content;
  assert.match(system, /verify-page/);
  assert.match(system, /Verify a result on the task page/);
  assert.ok(!system.includes(skillBody));
  const toolOutputs = fixture.prompts[1].at(-1).content;
  const loaded = toolOutputs.find(part => part.toolCallId === 'approved').output.value;
  assert.equal(loaded.name, 'verify-page');
  assert.equal(loaded.instructions, skillBody);
  assert.equal(toolOutputs.find(part => part.toolCallId === 'unknown').output.type, 'error-text');
});

test('cancelling an in-progress Skill read prevents its late result from reaching the model', async () => {
  const fixture = model([[call('loadSkill', '1', { name: 'verify-page' })]]);
  const controller = new AbortController();
  const agent = createBrowserExtensionAgent({
    model: fixture,
    transport: {
      async snapshot() { assert.fail('unexpected snapshot'); },
      async execute() { assert.fail('unexpected browser action'); },
    },
    skills: [{
      name: 'verify-page',
      description: 'Verify a result on the task page.',
      async load({ signal }) {
        controller.abort(new Error('Cancelled Skill read'));
        assert.equal(signal.aborted, true);
        return '# Late result';
      },
    }],
  });
  await assert.rejects(agent.generate({ prompt: 'Load the Skill.', abortSignal: controller.signal }), /Cancelled Skill read/);
  assert.equal(fixture.prompts.length, 1);
});

test('cancelling a run prevents a late action result from advancing the Agent', async () => {
  const fixture = model([[call('browser_click', '1', { ref: '@e3' })]]);
  const controller = new AbortController();
  const agent = createBrowserExtensionAgent({
    model: fixture,
    transport: {
      async snapshot() { assert.fail('the cancelled run read another snapshot'); },
      async execute(_action, _input, { signal }) {
        assert.ok(signal);
        controller.abort(new Error('Handed over'));
        assert.equal(signal.aborted, true);
        return { success: true };
      },
    },
  });
  await assert.rejects(agent.generate({ prompt: 'Click the fixture.', abortSignal: controller.signal }), /Handed over/);
  assert.equal(fixture.prompts.length, 1);
});

test('one model response cannot issue overlapping browser commands', async () => {
  const fixture = model([[
    call('browser_click', '1', { ref: '@e3' }),
    call('browser_click', '2', { ref: '@e4' }),
  ]]);
  const dispatched = [];
  const agent = createBrowserExtensionAgent({
    model: fixture,
    maxSteps: 1,
    transport: {
      async snapshot() { assert.fail('unexpected snapshot'); },
      async execute(_action, input) {
        dispatched.push(input.ref);
        await new Promise(resolve => setImmediate(resolve));
        return { success: true };
      },
    },
  });
  const result = await agent.generate({ prompt: 'Click once.' });
  assert.deepEqual(dispatched, ['@e3']);
  assert.equal(fixture.prompts.length, 1);
  assert.match(result.steps[0].content.find(part => part.type === 'tool-error').error.message, /already in progress/);
});
