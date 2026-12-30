export interface BrowserAgentMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: BrowserAgentToolCall[];
  tool_call_id?: string;
}
export interface BrowserAgentToolCall {
  id: string;
  type?: 'function';
  function?: { name?: string; arguments?: string };
}
function estimateTextTokens(value: string) {
  let asciiBytes = 0;
  let nonAsciiBytes = 0;
  for (const character of value) {
    const codePoint = character.codePointAt(0) || 0;
    if (codePoint <= 0x7f) asciiBytes++;
    else nonAsciiBytes += codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
  }
  return Math.ceil(asciiBytes / 3) + Math.ceil(nonAsciiBytes / 3);
}

/** Conservative browser-safe estimate used for context-window enforcement without a model tokenizer. */
export function estimateBrowserAgentTokens(messages: BrowserAgentMessage[], tools: unknown[] = []) {
  return estimateTextTokens(JSON.stringify({ messages, tools })) + messages.length * 4;
}

function messageUnits(messages: BrowserAgentMessage[]) {
  const units: BrowserAgentMessage[][] = [];
  for (let index = 0; index < messages.length;) {
    const message = messages[index];
    if (message.role === 'tool') throw new Error('Browser Agent context contains an orphan tool result.');
    const unit = [message];
    index++;
    if (message.role === 'assistant' && message.tool_calls?.length) {
      const pending = new Set(message.tool_calls.map(call => call.id));
      while (index < messages.length && messages[index].role === 'tool') {
        const toolMessage = messages[index];
        if (!toolMessage.tool_call_id || !pending.delete(toolMessage.tool_call_id))
          throw new Error('Browser Agent context contains an unmatched tool result.');
        unit.push(toolMessage);
        index++;
      }
      if (pending.size) throw new Error('Browser Agent context contains a tool call without its result.');
    }
    units.push(unit);
  }
  return units;
}

export class TokenLimiter {
  private readonly limit: number;
  private readonly overflowMessage: string;

  constructor(options: { limit: number; trimMode: 'contiguous'; overflowMessage: string }) {
    if (!Number.isInteger(options?.limit) || options.limit < 128)
      throw new Error('TokenLimiter limit must be an integer of at least 128.');
    if (options.trimMode !== 'contiguous') throw new Error('TokenLimiter only supports contiguous trimming.');
    if (typeof options.overflowMessage !== 'string' || !options.overflowMessage.trim())
      throw new Error('TokenLimiter overflowMessage is required.');
    this.limit = options.limit;
    this.overflowMessage = options.overflowMessage.trim();
  }

  process(messages: BrowserAgentMessage[], context: { tools: unknown[] }) {
    if (estimateBrowserAgentTokens(messages, context.tools) <= this.limit) return [...messages];
    let systemCount = 0;
    while (messages[systemCount]?.role === 'system') systemCount++;
    const prefix = messages.slice(0, systemCount);
    const marker: BrowserAgentMessage = { role: 'user', content: this.overflowMessage };
    if (estimateBrowserAgentTokens([...prefix, marker], context.tools) > this.limit)
      throw new Error('TokenLimiter limit is smaller than the fixed system and tool context.');
    const units = messageUnits(messages.slice(systemCount));
    const retained: BrowserAgentMessage[][] = [];
    for (let index = units.length - 1; index >= 0; index--) {
      const candidate = [...prefix, marker, ...units[index], ...retained.flat()];
      if (estimateBrowserAgentTokens(candidate, context.tools) <= this.limit) retained.unshift(units[index]);
      else {
        if (!retained.length && units[index].some(message => message.role === 'tool')) {
          const compacted = units[index].map(message => message.role === 'tool'
            ? { ...message, content: JSON.stringify({ success: false,
              error: 'Tool result omitted because it exceeds the context window. Request a narrower result before continuing.' }) }
            : message.role === 'assistant' && message.tool_calls?.length ? { ...message, content: null } : message);
          if (estimateBrowserAgentTokens([...prefix, marker, ...compacted], context.tools) > this.limit)
            throw new Error('TokenLimiter limit cannot contain the latest tool step.');
          retained.unshift(compacted);
        }
        break;
      }
    }
    return [...prefix, marker, ...retained.flat()];
  }
}
