const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createTool } = require('@mastra/core/tools');
const { z } = require('zod');
const { createBrowserAgent, createBrowserTools } = require('@joyally/agent-browser');

test('Mastra Browser Agent delegates actions to a host-owned transport', async () => {
  const calls = [];
  const transport = {
    snapshot: async input => { calls.push(['snapshot', input]); return { snapshot: 'button "Go" [ref=@e1]' }; },
    execute: async (action, input) => { calls.push([action, input]); return { success: true }; },
  };
  const tools = createBrowserTools(transport);
  assert.deepEqual(await tools.browser_snapshot.execute({ offset: 0 }), { snapshot: 'button "Go" [ref=@e1]' });
  assert.deepEqual(await tools.browser_click.execute({ ref: '@e1' }), { success: true });
  assert.deepEqual(await tools.browser_goto.execute({ url: 'https://example.com/next' }), { success: true });
  assert.equal(tools.browser_goto.inputSchema.safeParse({ url: 'http://127.0.0.1:4328/task/next' }).success, true);
  assert.equal(tools.browser_goto.inputSchema.safeParse({ url: 'http://localhost:4328/task/next' }).success, true);
  assert.equal(tools.browser_goto.inputSchema.safeParse({ url: 'http://example.com/task' }).success, false);
  assert.deepEqual(await tools.browser_screenshot.execute({ fullPage: false }), { success: true });
  assert.deepEqual(calls, [
    ['snapshot', { offset: 0 }], ['click', { ref: '@e1' }],
    ['goto', { url: 'https://example.com/next' }], ['screenshot', { fullPage: false }],
  ]);
  const agent = createBrowserAgent({ model: 'openai/gpt-4o-mini', transport });
  assert.equal(agent.name, '小可 Browser Agent');
  const instructions = await agent.getInstructions();
  assert.doesNotMatch(instructions, /验证码|收费|身份不明/);
  assert.match(instructions, /任务是否完成.*新页面或业务反馈判断/);
});

test('the same Mastra Agent can call host-owned task tools without replacing browser tools', async () => {
  const calls = [];
  let step = 0;
  const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  const model = { specificationVersion: 'v2', provider: 'koko-test', modelId: 'task-tool', supportedUrls: {},
    async doGenerate() {
      return step++ === 0
        ? { content: [{ type: 'tool-call', toolCallId: 'report-1', toolName: 'report_booking_result',
          input: '{"evidence":"Selected time: 13:30"}' }], finishReason: 'tool-calls', usage, warnings: [] }
        : { content: [{ type: 'text', text: 'Reported the observed booking state.' }], finishReason: 'stop', usage, warnings: [] };
    },
  };
  const transport = { snapshot: async () => ({ snapshot: '' }), execute: async () => ({ success: true }) };
  const taskTools = { report_booking_result: createTool({ id: 'report_booking_result',
    description: 'Report a page-backed result.', inputSchema: z.object({ evidence: z.string() }),
    execute: async input => { calls.push(input); return { accepted: input.evidence === 'Selected time: 13:30' }; },
  }) };
  const agent = createBrowserAgent({ model, transport, taskTools });
  const result = await agent.generate('Report the current booking state.', { maxSteps: 3 });
  assert.deepEqual(calls, [{ evidence: 'Selected time: 13:30' }]);
  assert.match(result.text, /Reported the observed booking state/);
  assert.throws(() => createBrowserAgent({ model, transport,
    taskTools: { browser_snapshot: taskTools.report_booking_result } }), /cannot replace browser tools: browser_snapshot/);
});

test('visual grounding is opt-in and returns image content with fresh refs', async () => {
  const imageDataUrl = `data:image/jpeg;base64,${Buffer.from('test image').toString('base64')}`;
  const calls = [];
  const transport = {
    snapshot: async () => ({ snapshot: '' }),
    execute: async (action, input) => {
      calls.push([action, input]);
      return { success: true, imageDataUrl, snapshot: 'button "Continue" [ref=@e1]' };
    },
  };
  assert.equal('browser_visual_snapshot' in createBrowserTools(transport), false);
  const tools = createBrowserTools(transport, { visualGrounding: true });
  assert.deepEqual(await tools.browser_visual_snapshot.execute({}), { content: [
    { type: 'text', text: 'button "Continue" [ref=@e1]' },
    { type: 'image', data: Buffer.from('test image').toString('base64'), mimeType: 'image/jpeg' },
  ] });
  assert.deepEqual(calls, [['visualSnapshot', {}]]);
});

test('tool cancellation reaches transport and stops queued work', async () => {
  const controller = new AbortController();
  let observedSignal;
  const tools = createBrowserTools({
    snapshot: async () => ({ snapshot: '' }),
    execute: async (_action, _input, context) => {
      observedSignal = context.signal;
      return new Promise((_resolve, reject) => context.signal.addEventListener('abort', () => reject(context.signal.reason), { once: true }));
    },
  });
  const work = tools.browser_click.execute({ ref: '@e1' }, { abortSignal: controller.signal });
  controller.abort(new Error('stopped'));
  await assert.rejects(work, /stopped/);
  assert.equal(observedSignal, controller.signal);
});
