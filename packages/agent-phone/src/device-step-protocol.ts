import { z } from 'zod';
import { phoneActionFormatInstruction } from './cloud-phone-tool-contract';

export const DEVICE_STEP_TOOL_NAME = 'device_step';
const MAX_PROTOCOL_RESPONSE_BYTES = 2 * 1024 * 1024;

const nestedActionInstruction = phoneActionFormatInstruction
  .replace('phone_action 参数', 'device_step 的 action 字段')
  .replace(
    '目标不确定时用 phone_observe 重新观察',
    '目标不确定时使用 {"type":"observe"} 重新观察'
  );

export const deviceStepProtocolInstruction = `当前模型协议只注册一个工具 device_step，服务端负责映射真实设备工具名。每轮必须调用一次且只能选择一种类型：读取画面用 {"type":"observe"}；手机操作用 {"type":"action","action":<动作对象>}；结束任务用 {"type":"final","final":{"text":"<结果>","status":"completed或failed","failedMsg":"<失败原因，可选>"}}。不能直接调用 phone_observe、phone_action、finalAnswer、web_search、observe、浏览器工具或任何别名。${nestedActionInstruction}`;

const legacyToolNames = new Set([
  'phone_observe',
  'phone_action',
  'finalAnswer',
  'final-answer',
  'final_answer',
]);

type JsonObject = Record<string, any>;

function isEventStream(response: Response): boolean {
  return (
    response.ok &&
    !!response.body &&
    !!response.headers.get('content-type')?.includes('text/event-stream')
  );
}

async function readBoundedEventStreamText(response: Response): Promise<string> {
  const announced = Number(response.headers.get('content-length'));
  if (Number.isFinite(announced) && announced > MAX_PROTOCOL_RESPONSE_BYTES) {
    await response.body?.cancel();
    throw new Error('设备步骤协议响应超过 2MB 安全上限，未执行任何动作');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_PROTOCOL_RESPONSE_BYTES) {
      await reader.cancel();
      throw new Error('设备步骤协议响应超过 2MB 安全上限，未执行任何动作');
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

async function rewriteEventStream(
  response: Response,
  rewrite: (data: JsonObject) => void
): Promise<Response> {
  if (!isEventStream(response)) return response;
  const text = await readBoundedEventStreamText(response);
  const lines = text.split('\n');
  for (const [index, line] of lines.entries()) {
    if (!line.startsWith('data:')) continue;
    let data: JsonObject;
    try {
      data = JSON.parse(line.slice(5).trim());
    } catch {
      continue;
    }
    rewrite(data);
    lines[index] = `data: ${JSON.stringify(data)}${
      line.endsWith('\r') ? '\r' : ''
    }`;
  }
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  return new Response(lines.join('\n'), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function protocolChoice(body: JsonObject): boolean {
  return (
    body.tool_choice?.type === 'function' &&
    body.tool_choice?.function?.name === DEVICE_STEP_TOOL_NAME &&
    Array.isArray(body.tools) &&
    body.tools.length === 1 &&
    body.tools[0]?.function?.name === DEVICE_STEP_TOOL_NAME
  );
}

/**
 * The server owns the only model-visible function name. Provider output cannot
 * widen that capability: arguments still pass the strict device_step schema.
 */
export function createFixedDeviceStepNameTransport(
  transport: typeof fetch
): typeof fetch {
  return async (url, init) => {
    let fixed = false;
    if (typeof init?.body === 'string') {
      try {
        fixed = protocolChoice(JSON.parse(init.body));
      } catch {
        /* passthrough */
      }
    }
    const response = await transport(url, init);
    if (!fixed) return response;
    return rewriteEventStream(response, data => {
      for (const choice of data.choices || []) {
        for (const tool of choice.delta?.tool_calls || []) {
          tool.function = { ...tool.function, name: DEVICE_STEP_TOOL_NAME };
        }
      }
    });
  };
}

function toolDefinition(
  tools: JsonObject[],
  name: string
): JsonObject | undefined {
  return tools.find(
    tool => tool?.type === 'function' && tool.function?.name === name
  )?.function;
}

function objectSchema(schema: unknown): JsonObject {
  return schema && typeof schema === 'object'
    ? (schema as JsonObject)
    : { type: 'object' };
}

function protocolVariants(tools: JsonObject[]): JsonObject[] {
  const observe = toolDefinition(tools, 'phone_observe');
  const action = toolDefinition(tools, 'phone_action');
  const final =
    toolDefinition(tools, 'finalAnswer') ||
    toolDefinition(tools, 'final-answer');
  return [
    ...(observe
      ? [
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              type: { const: 'observe', description: '读取当前手机画面' },
            },
            required: ['type'],
          },
        ]
      : []),
    ...(action
      ? [
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              type: { const: 'action', description: '执行一个手机动作' },
              action: objectSchema(action.parameters),
            },
            required: ['type', 'action'],
          },
        ]
      : []),
    ...(final
      ? [
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              type: { const: 'final', description: '结束任务并返回结果' },
              final: objectSchema(final.parameters),
            },
            required: ['type', 'final'],
          },
        ]
      : []),
  ];
}

function protocolArguments(name: string, raw: unknown): string | undefined {
  if (name === 'phone_observe') return JSON.stringify({ type: 'observe' });
  const field =
    name === 'phone_action'
      ? 'action'
      : ['finalAnswer', 'final-answer', 'final_answer'].includes(name)
      ? 'final'
      : undefined;
  if (!field) return undefined;
  if (typeof raw === 'string') return `{"type":"${field}","${field}":${raw}}`;
  return JSON.stringify({ type: field, [field]: raw });
}

function translateHistory(messages: unknown): unknown {
  if (!Array.isArray(messages)) return messages;
  return messages.map(message => {
    if (
      !message ||
      typeof message !== 'object' ||
      (message as JsonObject).role !== 'assistant' ||
      !Array.isArray((message as JsonObject).tool_calls)
    )
      return message;
    return {
      ...(message as JsonObject),
      tool_calls: (message as JsonObject).tool_calls.map((tool: JsonObject) => {
        const name = tool.function?.name;
        const args = protocolArguments(name, tool.function?.arguments);
        if (!args) return tool;
        return {
          ...tool,
          function: {
            ...tool.function,
            name: DEVICE_STEP_TOOL_NAME,
            arguments: args,
          },
        };
      }),
    };
  });
}

function translatedCall(raw: string): { name: string; arguments: string } {
  const input = JSON.parse(raw);
  if (input?.type === 'observe')
    return { name: 'phone_observe', arguments: '{}' };
  if (input?.type === 'action')
    return { name: 'phone_action', arguments: JSON.stringify(input.action) };
  if (input?.type === 'final')
    return { name: 'finalAnswer', arguments: JSON.stringify(input.final) };
  throw new Error('设备步骤协议返回未知类型，未执行任何动作');
}

async function translateProtocolResponse(
  response: Response
): Promise<Response> {
  if (!isEventStream(response)) return response;
  const text = await readBoundedEventStreamText(response);
  const lines = text.split('\n');
  const calls = new Map<
    string,
    { raw: string; mapped?: { name: string; arguments: string } }
  >();
  const frames: Array<{ index: number; data: JsonObject }> = [];
  for (const [index, line] of lines.entries()) {
    if (!line.startsWith('data:')) continue;
    let data: JsonObject;
    try {
      data = JSON.parse(line.slice(5).trim());
    } catch {
      continue;
    }
    frames.push({ index, data });
    for (const choice of data.choices || []) {
      for (const tool of choice.delta?.tool_calls || []) {
        const key = `${choice.index ?? 0}:${tool.index ?? 0}`;
        const call = calls.get(key) || { raw: '' };
        if (typeof tool.function?.arguments === 'string')
          call.raw += tool.function.arguments;
        calls.set(key, call);
      }
    }
  }
  for (const call of calls.values()) call.mapped = translatedCall(call.raw);
  const written = new Set<string>();
  for (const { index, data } of frames) {
    let changed = false;
    for (const choice of data.choices || []) {
      for (const tool of choice.delta?.tool_calls || []) {
        const key = `${choice.index ?? 0}:${tool.index ?? 0}`;
        const mapped = calls.get(key)?.mapped;
        if (!mapped) continue;
        tool.function = {
          ...tool.function,
          name: mapped.name,
          arguments: written.has(key) ? '' : mapped.arguments,
        };
        written.add(key);
        changed = true;
      }
    }
    if (changed)
      lines[index] = `data: ${JSON.stringify(data)}${
        lines[index].endsWith('\r') ? '\r' : ''
      }`;
  }
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  return new Response(lines.join('\n'), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Converts legacy runtime tools to one model-facing protocol tool and back. */
export function createDeviceStepProtocolTransport(
  transport: typeof fetch
): typeof fetch {
  return async (url, init) => {
    if (typeof init?.body !== 'string') return transport(url, init);
    let body: JsonObject;
    try {
      body = JSON.parse(init.body);
    } catch {
      return transport(url, init);
    }
    if (!Array.isArray(body.tools)) return transport(url, init);
    const sourceTools = body.tools.filter((tool: JsonObject) =>
      legacyToolNames.has(tool?.function?.name)
    );
    const variants = protocolVariants(sourceTools);
    if (!variants.length) return transport(url, init);
    body.tools = [
      {
        type: 'function',
        function: {
          name: DEVICE_STEP_TOOL_NAME,
          description:
            '执行唯一的一步手机协议：observe 读取画面，action 执行动作，final 结束任务。每轮只能选择一种类型。',
          parameters: { oneOf: variants },
        },
      },
    ];
    body.messages = translateHistory(body.messages);
    body.enable_thinking = false;
    body.parallel_tool_calls = false;
    body.tool_choice = {
      type: 'function',
      function: { name: DEVICE_STEP_TOOL_NAME },
    };
    const headers = new Headers(init.headers);
    headers.delete('content-length');
    const response = await transport(url, {
      ...init,
      headers,
      body: JSON.stringify(body),
    });
    return translateProtocolResponse(response);
  };
}

export function createDeviceStepSchema(options: {
  phoneAction: z.ZodType;
  finalAnswer: z.ZodType;
}): z.ZodType {
  return z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('observe') }),
    z.strictObject({ type: z.literal('action'), action: options.phoneAction }),
    z.strictObject({ type: z.literal('final'), final: options.finalAnswer }),
  ]);
}

export function createActiveDeviceStepSchema(
  fullSchema: z.ZodType,
  body: JsonObject
): z.ZodType {
  const variants = body.tools?.[0]?.function?.parameters?.oneOf;
  if (!Array.isArray(variants)) return fullSchema;
  const active = new Set(
    variants.map((variant: JsonObject) => variant?.properties?.type?.const)
  );
  const choices: z.ZodTypeAny[] = [];
  const full = fullSchema as any;
  for (const option of full.options as any[]) {
    const value = option.shape.type.value;
    if (active.has(value)) choices.push(option);
  }
  return choices.length === 1
    ? choices[0]
    : choices.length > 1
    ? z.discriminatedUnion('type', choices as any)
    : fullSchema;
}
