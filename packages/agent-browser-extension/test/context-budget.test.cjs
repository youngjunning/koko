const { test } = require('node:test');
const assert = require('node:assert/strict');
const { TokenLimiter, estimateBrowserAgentTokens } = require('@joyally/agent-browser-extension/agent');

function toolStep(index, size = 0) {
  const id = `call-${index}`;
  return [
    { role: 'assistant', content: `模型步骤 ${index}`, tool_calls: [{ id, type: 'function',
      function: { name: 'browser_snapshot', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: id, content: JSON.stringify({ success: true,
      snapshot: `页面 ${index} ${'记录 '.repeat(size)}` }) }
  ];
}

test('TokenLimiter keeps a contiguous suffix without splitting tool calls from their results', () => {
  const tools = [{ type: 'function', function: { name: 'browser_snapshot', description: '读取页面',
    parameters: { type: 'object', properties: {} } } }];
  const messages = [{ role: 'system', content: '系统指令与业务入参' }, { role: 'user', content: '初始任务' },
    ...toolStep(1, 600), ...toolStep(2, 600), ...toolStep(3, 600)];
  const limiter = new TokenLimiter({ limit: 900, trimMode: 'contiguous',
    overflowMessage: '较早页面过程已压缩；继续依据最近工具结果。' });

  const limited = limiter.process(messages, { tools });
  const ids = new Set(limited.filter(message => message.tool_calls)
    .flatMap(message => message.tool_calls.map(call => call.id)));
  assert.ok(limited.length < messages.length);
  assert.equal(limited[0].role, 'system');
  assert.equal(limited[1].content, '较早页面过程已压缩；继续依据最近工具结果。');
  for (const message of limited.filter(message => message.role === 'tool'))
    assert.equal(ids.has(message.tool_call_id), true, `orphan tool result ${message.tool_call_id}`);
  assert.ok(estimateBrowserAgentTokens(limited, tools) <= 900);
  assert.equal(limited.at(-1).tool_call_id, 'call-3');
  assert.match(limited.at(-1).content, /exceeds the context window/);
});
