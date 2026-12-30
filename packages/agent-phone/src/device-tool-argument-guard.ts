import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  cloudPhoneSchemaIssuePaths,
  phoneActionFormatInstruction,
} from './cloud-phone-tool-contract';
import {
  DEVICE_STEP_TOOL_NAME,
  deviceStepProtocolInstruction,
} from './device-step-protocol';

const MAX_REGENERATIONS = 3;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const RETRY_INSTRUCTION =
  '上一轮手机工具调用校验未通过，该无效调用没有执行。请依据当前截图重新生成当前未执行步骤的合法工具调用；必须使用本轮实际注册的工具名及合法参数，不使用外部搜索、浏览器工具或别名；不要重复已经成功的动作，不要猜测或补造坐标。参数必须是一个完整的 JSON 对象，所有字段名使用双引号，禁止尾逗号和 Markdown 代码块。';
const PHONE_ACTION_RETRY_INSTRUCTION = phoneActionFormatInstruction;

type ToolArgumentNormalization = 'markdown_fence' | 'encoded_object' | 'trailing_comma' | 'missing_container_closers';
type ToolArgumentSyntaxIssue = 'unterminated_string' | 'mismatched_delimiter' | 'unclosed_container' | 'duplicate_key' | 'invalid_syntax';

export type PhoneToolArgumentParser = (
  raw: string,
  options: { allowMissingContainerClosers: boolean }
) =>
  | { ok: true; value: Record<string, unknown>; normalization?: ToolArgumentNormalization }
  | { ok: false; code: 'INVALID_JSON'; syntaxIssue: ToolArgumentSyntaxIssue }
  | { ok: false; code: 'NON_OBJECT_ARGUMENTS' };

interface Call {
  id: string;
  name: string;
  raw: unknown;
  normalizedName?: string;
  normalizedRaw?: string;
  protocolError?: string;
  schemaIssues?: string[];
  jsonNormalization?: ToolArgumentNormalization;
  jsonSyntaxIssue?: ToolArgumentSyntaxIssue;
}
export interface ToolArgumentDiagnostic {
  phase: 'history' | 'response' | 'normalized' | 'regenerated';
  code: string;
  toolCallId: string;
  toolName: string;
  argumentType: string;
  argumentLength: number;
  sha256: string;
  regeneration: number;
  maxRegenerations: number;
  replacementToolCallId?: string;
  schemaIssues?: string[];
  jsonNormalization?: ToolArgumentNormalization;
  jsonSyntaxIssue?: ToolArgumentSyntaxIssue;
  recovery?: 'non-stream-pending';
  recoveryStage?: string;
  httpStatus?: number;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

type ToolCallFailure = Pick<ToolArgumentDiagnostic, 'code' | 'jsonSyntaxIssue'>;

const invalidJsonReasons: Record<ToolArgumentSyntaxIssue, string> = {
  duplicate_key: '手机工具参数包含重复字段',
  unterminated_string: '手机工具参数中的 JSON 字符串未闭合',
  mismatched_delimiter: '手机工具参数中的 JSON 括号不匹配',
  unclosed_container: '手机工具参数中的 JSON 对象或数组未闭合',
  invalid_syntax: '手机工具参数的 JSON 语法错误',
};

const toolCallFailureReasons: Readonly<Record<string, string>> = {
  INVALID_TOOL_INDEX: '手机工具调用序号无效',
  CONFLICTING_TOOL_CALL_ID: '手机工具调用标识不一致',
  CONFLICTING_TOOL_NAME: '手机工具调用名称不一致',
  MISSING_TOOL_NAME: '手机工具调用缺少工具名称',
  UNKNOWN_TOOL_NAME: '模型返回了未注册的手机工具',
  MISSING_TOOL_CALL_ID: '手机工具调用缺少标识',
  MISSING_ARGUMENTS: '手机工具调用缺少参数',
  NON_STRING_ARGUMENTS: '手机工具调用的参数编码应为字符串',
  NON_OBJECT_ARGUMENTS: '手机工具参数应为 JSON 对象',
  MISSING_TOOL_SCHEMA: '手机工具缺少参数校验规则',
  SCHEMA_MISMATCH: '手机工具参数的字段或字段值不符合要求',
  MISSING_TOOL_CALL: '模型未返回手机工具调用',
  MULTIPLE_TOOL_CALLS: '模型返回的手机工具调用过多',
  REGENERATION_MISSING_PHONE_ACTION: '模型未重新生成待执行的手机操作',
  NON_STREAM_RECOVERY_UNAVAILABLE: '非流式手机工具纠错请求不可用',
};

export function deviceToolFailureReason({ code, jsonSyntaxIssue }: ToolCallFailure): string {
  if (code === 'INVALID_JSON')
    return invalidJsonReasons[jsonSyntaxIssue ?? 'invalid_syntax'];
  return toolCallFailureReasons[code] ?? '手机工具调用校验未通过';
}

const safeIssuePaths = new Set([
  ...cloudPhoneSchemaIssuePaths,
  'text',
  'status',
  'failedMsg',
  'evidences',
  'type',
  'action',
  'final',
  ...[...cloudPhoneSchemaIssuePaths].map(path => `action.${path}`),
  'final.text',
  'final.status',
  'final.failedMsg',
  'final.evidences',
]);
const knownToolNameAliases: Record<string, string> = {
  'final-answer': 'finalAnswer',
  final_answer: 'finalAnswer',
};
function schemaIssues(issues: z.ZodIssue[]): string[] {
  return [
    ...new Set(
      issues.flatMap(issue => {
        const path = issue.path.join('.') || 'root';
        if (path !== 'root' && !safeIssuePaths.has(path)) return [];
        const expected =
          issue.code === 'invalid_type' &&
          ['number', 'string', 'boolean', 'object'].includes(issue.expected)
            ? `expected_${issue.expected}`
            : issue.code;
        return [`${path}:${expected}`];
      })
    ),
  ].slice(0, 8);
}

function diagnostic(
  call: Call,
  code: string,
  phase: ToolArgumentDiagnostic['phase'],
  regeneration: number
): ToolArgumentDiagnostic {
  const raw =
    typeof call.raw === 'string'
      ? call.raw
      : JSON.stringify(call.raw) ?? '[missing]';
  // Only structural evidence crosses into session memory or server logs.
  return {
    phase,
    code,
    toolCallId: call.id,
    toolName:
      typeof call.name === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(call.name)
        ? call.name
        : '[missing-or-invalid]',
    argumentType:
      call.raw === undefined
        ? 'missing'
        : call.raw === null
        ? 'null'
        : typeof call.raw,
    argumentLength: raw.length,
    sha256: createHash('sha256').update(raw).digest('hex'),
    regeneration,
    maxRegenerations: MAX_REGENERATIONS,
    ...(call.schemaIssues?.length ? { schemaIssues: call.schemaIssues } : {}),
    ...(call.jsonNormalization ? { jsonNormalization: call.jsonNormalization } : {}),
    ...(call.jsonSyntaxIssue ? { jsonSyntaxIssue: call.jsonSyntaxIssue } : {}),
  };
}

async function readBoundedResponseText(
  response: Response
): Promise<string | undefined> {
  if (!response.body) return undefined;
  const announced = Number(response.headers.get('content-length'));
  if (Number.isFinite(announced) && announced > MAX_RESPONSE_BYTES) {
    await response.body.cancel().catch(() => undefined);
    return undefined;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

/** 每次只缓冲一轮模型输出；校验结束前不向执行器暴露任何调用。 */
export function createDeviceToolArgumentGuard(
  transport: typeof fetch,
  schemas: Record<string, z.ZodType>,
  record: (event: ToolArgumentDiagnostic) => Promise<void>,
  options: {
    parseArguments: PhoneToolArgumentParser;
    requireToolCall?: boolean;
    maxToolCalls?: number;
    exactSchemaOutput?: boolean;
    responseSchemas?: (body: Record<string, any>) => Record<string, z.ZodType>;
    retryTransportError?: (
      error: unknown,
      attempt: number
    ) => boolean | Promise<boolean>;
  }
): typeof fetch {
  let stopped: Error | undefined;
  const stop = (failure: ToolCallFailure, stage = ''): never => {
    stopped = new Error(`${stage}${deviceToolFailureReason(failure)}。任务已停止，当前无效动作未执行。`);
    throw stopped;
  };
  const knownHistory = new Set<string>();
  const validate = (
    call: Call,
    allowedNames: Set<string>,
    activeSchemas: Record<string, z.ZodType>,
    phase: 'history' | 'response' = 'response'
  ): string | undefined => {
    if (call.protocolError) return call.protocolError;
    if (typeof call.name !== 'string' || !call.name.trim())
      return 'MISSING_TOOL_NAME';
    if (!allowedNames.has(call.name)) {
      const canonicalName = knownToolNameAliases[call.name];
      if (
        !canonicalName ||
        !allowedNames.has(canonicalName) ||
        !activeSchemas[canonicalName]
      )
        return 'UNKNOWN_TOOL_NAME';
      call.name = canonicalName;
      call.normalizedName = canonicalName;
    }
    if (typeof call.id !== 'string' || !call.id.trim())
      return 'MISSING_TOOL_CALL_ID';
    if (call.raw === undefined) return 'MISSING_ARGUMENTS';
    if (typeof call.raw !== 'string') return 'NON_STRING_ARGUMENTS';
    const decoded = options.parseArguments(call.raw, {
      allowMissingContainerClosers: true,
    });
    if (decoded.ok === false) {
      if (decoded.code === 'INVALID_JSON')
        call.jsonSyntaxIssue = decoded.syntaxIssue;
      return decoded.code;
    }
    const { value, normalization } = decoded;
    if (normalization === 'trailing_comma') {
      if (phase === 'history') return 'INVALID_JSON';
      if (!activeSchemas[call.name]) return 'MISSING_TOOL_SCHEMA';
    }
    if (normalization) {
      call.jsonNormalization = normalization;
      call.normalizedRaw = JSON.stringify(value);
    }
    if (activeSchemas[call.name]) {
      const parsed = activeSchemas[call.name].safeParse(value);
      if (!parsed.success) {
        call.schemaIssues = schemaIssues(parsed.error.issues);
        return 'SCHEMA_MISMATCH';
      }
      // Zod object schemas strip unknown keys by default. For the model-facing
      // device protocol, accepting a stripped parse while forwarding the raw
      // JSON would let unvalidated fields cross the execution boundary.
      if (options.exactSchemaOutput && !isDeepStrictEqual(parsed.data, value)) {
        call.schemaIssues = ['root:unrecognized_keys'];
        return 'SCHEMA_MISMATCH';
      }
      if (call.normalizedRaw && !isDeepStrictEqual(parsed.data, value)) {
        call.schemaIssues = ['root:unrecognized_keys'];
        return 'SCHEMA_MISMATCH';
      }
    }
  };
  const report = async (event: ToolArgumentDiagnostic) => {
    // 日志失败不能变成重新执行设备动作的理由，也不打印原始异常或模型正文。
    await record(event).catch(() =>
      console.warn('[Device tool arguments] diagnostic persistence failed')
    );
  };
  return async (url, init) => {
    if (stopped) throw stopped;
    let regenerations = 0;
    let transportRetries = 0;
    if (typeof init?.body !== 'string') return transport(url, init);
    const body = JSON.parse(init.body);
    if (!Array.isArray(body.messages) || !body.stream)
      return transport(url, init);
    init.signal?.throwIfAborted();
    // HTTP 请求中的工具表是当前 Agent 的真实能力边界，不能从技能正文或旧历史推导别名。
    const allowedNames = new Set<string>(
      Array.isArray(body.tools)
        ? body.tools.flatMap((tool: { function?: { name?: unknown } }) =>
            typeof tool.function?.name === 'string' ? [tool.function.name] : []
          )
        : Object.keys(schemas)
    );
    const responseSchemas = options.responseSchemas?.(body) ?? schemas;
    const retryInstruction = (call?: Call) =>
      `${RETRY_INSTRUCTION} 本轮可用工具：${[...allowedNames].join('、')}。${
        call?.schemaIssues?.length
          ? `本次未通过字段（只列字段和类型，不含原值）：${call.schemaIssues.join(
              '、'
            )}。`
          : ''
      }${
        call?.name === DEVICE_STEP_TOOL_NAME
          ? ` ${deviceStepProtocolInstruction}`
          : call?.name === 'phone_action' && allowedNames.has('phone_action')
          ? ` ${PHONE_ACTION_RETRY_INSTRUCTION}`
          : ''
      }`;
    const constrainRetry = () => {
      // The gateway rejects required tool choice in thinking mode. Restrict only
      // the correction request; the original call and later steps keep their settings.
      if (!Array.isArray(body.tools) || !allowedNames.size) return;
      body.enable_thinking = false;
      body.parallel_tool_calls = false;
      body.tool_choice =
        allowedNames.size === 1
          ? { type: 'function', function: { name: [...allowedNames][0] } }
          : 'required';
    };

    const recoverWithoutStreaming = async (
      invalid: Call
    ): Promise<{ response: Response } | { failure: ToolCallFailure }> => {
      const unavailable = async (stage: string, httpStatus?: number) => {
        await report({
          ...diagnostic(
            invalid,
            'NON_STREAM_RECOVERY_UNAVAILABLE',
            'response',
            regenerations
          ),
          recoveryStage: stage,
          ...(httpStatus ? { httpStatus } : {}),
        });
        return { failure: { code: 'NON_STREAM_RECOVERY_UNAVAILABLE' } };
      };
      const rejected = async (call: Call, code: string) => {
        await report({
          ...diagnostic(call, code, 'response', regenerations),
          recoveryStage: 'validation',
        });
        return { failure: { code, jsonSyntaxIssue: call.jsonSyntaxIssue } };
      };
      init.signal?.throwIfAborted();
      const recoveryBody = {
        ...body,
        stream: false,
        messages: [
          ...body.messages,
          { role: 'user', content: retryInstruction(invalid) },
        ],
      };
      const headers = new Headers(init.headers);
      headers.delete('content-length');
      let response: Response;
      try {
        response = await transport(url, {
          ...init,
          headers,
          body: JSON.stringify(recoveryBody),
        });
      } catch (error) {
        init.signal?.throwIfAborted();
        console.error('[Device tool arguments] non-stream recovery transport failed', error);
        return unavailable('transport');
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return unavailable('http', response.status);
      }
      let payloadText: string | undefined;
      try {
        payloadText = await readBoundedResponseText(response);
      } catch (error) {
        init.signal?.throwIfAborted();
        console.error('[Device tool arguments] non-stream recovery response failed', error);
        return unavailable('response-read');
      }
      if (payloadText === undefined) return unavailable('response-size-or-body');
      let payload: any;
      try {
        payload = JSON.parse(payloadText);
      } catch {
        return unavailable('response-json');
      }
      const calls = payload?.choices?.[0]?.message?.tool_calls;
      const emptyCall: Call = { id: '', name: '', raw: undefined };
      if (!Array.isArray(calls) || calls.length === 0)
        return rejected(emptyCall, 'MISSING_TOOL_CALL');
      if (calls.length > 1) return rejected(emptyCall, 'MULTIPLE_TOOL_CALLS');
      const tool = calls[0];
      const recovered: Call = {
        id: tool?.id,
        name: tool?.function?.name,
        raw: tool?.function?.arguments,
      };
      const code = validate(recovered, allowedNames, responseSchemas);
      if (code) return rejected(recovered, code);
      await report({
        ...diagnostic(
          invalid,
          'NON_STREAM_REGENERATION_ACCEPTED',
          'regenerated',
          regenerations
        ),
        replacementToolCallId: recovered.id,
        usage: payload.usage,
      });
      const frame = {
        id: payload.id,
        choices: [
          {
            index: 0,
            delta: {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: recovered.id,
                  type: 'function',
                  function: {
                    name: recovered.name,
                    arguments: recovered.normalizedRaw ?? recovered.raw,
                  },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: payload.usage,
      };
      return {
        response: new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, {
          headers: { 'content-type': 'text/event-stream' },
        }),
      };
    };

    const invalidIds = new Set<string>();
    let newHistory = false;
    let retried: Call | undefined;
    for (const message of body.messages) {
      if (message.role !== 'assistant' || !Array.isArray(message.tool_calls))
        continue;
      for (const tool of message.tool_calls) {
        const call: Call = {
          id: tool.id,
          name: tool.function?.name,
          raw: tool.function?.arguments,
        };
        const code = validate(call, allowedNames, schemas, 'history');
        if (!code) continue;
        invalidIds.add(call.id);
        const key = call.id + ':' + JSON.stringify(call.raw);
        if (knownHistory.has(key)) continue;
        knownHistory.add(key);
        newHistory = true;
        retried ||= call;
        await report(diagnostic(call, code, 'history', regenerations));
      }
    }
    if (invalidIds.size) {
      // 成对移除坏调用和其 tool result，保留同一消息中的成功调用及原有图片。
      body.messages = body.messages.flatMap((message: Record<string, any>) => {
        if (message.role === 'tool' && invalidIds.has(message.tool_call_id))
          return [];
        if (message.role !== 'assistant' || !Array.isArray(message.tool_calls))
          return [message];
        const calls = message.tool_calls.filter(
          (tool: { id: string }) => !invalidIds.has(tool.id)
        );
        if (calls.length === message.tool_calls.length) return [message];
        const { tool_calls: _discarded, ...rest } = message;
        return [
          {
            ...rest,
            ...(calls.length ? { tool_calls: calls } : {}),
            content: message.content || '先前无效手机工具调用未执行。',
          },
        ];
      });
    }
    if (newHistory) {
      regenerations++;
      body.messages.push({ role: 'user', content: retryInstruction(retried) });
      constrainRetry();
    }

    requestLoop: for (;;) {
      init.signal?.throwIfAborted();
      // 历史清理或重新生成提示会改变正文长度，交给底层传输重新计算。
      const requestHeaders = new Headers(init.headers);
      requestHeaders.delete('content-length');
      let response: Response;
      try {
        response = await transport(url, {
          ...init,
          headers: requestHeaders,
          body: JSON.stringify(body),
        });
      } catch (error) {
        if (await options.retryTransportError?.(error, transportRetries)) {
          transportRetries++;
          continue requestLoop;
        }
        throw error;
      }
      if (
        !response.ok ||
        !response.headers.get('content-type')?.includes('text/event-stream') ||
        !response.body
      )
        return response;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let text = '';
      let bytes = 0;
      const abort = () => {
        void reader.cancel().catch(() => undefined);
      };
      init.signal?.addEventListener('abort', abort, { once: true });
      try {
        for (;;) {
          init.signal?.throwIfAborted();
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > MAX_RESPONSE_BYTES) {
            await reader.cancel();
            throw new Error('手机工具模型响应超过大小限制，未执行本轮动作');
          }
          text += decoder.decode(value, { stream: true });
        }
        text += decoder.decode();
        init.signal?.throwIfAborted();
      } catch (error) {
        if (await options.retryTransportError?.(error, transportRetries)) {
          transportRetries++;
          await reader.cancel(error).catch(() => undefined);
          continue requestLoop;
        }
        throw error;
      } finally {
        init.signal?.removeEventListener('abort', abort);
        reader.releaseLock();
      }
      const calls = new Map<string, Call>();
      let usage: ToolArgumentDiagnostic['usage'];
      const lines = text.split('\n');
      const frames: Array<{ index: number; data: any }> = [];
      for (const [index, line] of lines.entries()) {
        if (!line.startsWith('data:')) continue;
        let data;
        try {
          data = JSON.parse(line.slice(5).trim());
        } catch {
          continue;
        }
        frames.push({ index, data });
        if (data.usage) usage = data.usage;
        for (const choice of data.choices || []) {
          for (const tool of choice.delta?.tool_calls || []) {
            const key = `${choice.index ?? 0}:${tool.index ?? 0}`;
            const call = calls.get(key) || { id: '', name: '', raw: undefined };
            if (
              tool.index != null &&
              (!Number.isInteger(tool.index) || tool.index < 0)
            )
              call.protocolError = 'INVALID_TOOL_INDEX';
            if (
              typeof tool.id === 'string' &&
              tool.id &&
              call.id &&
              tool.id !== call.id
            )
              call.protocolError = 'CONFLICTING_TOOL_CALL_ID';
            if (
              typeof tool.function?.name === 'string' &&
              tool.function.name &&
              call.name &&
              tool.function.name !== call.name
            )
              call.protocolError = 'CONFLICTING_TOOL_NAME';
            if (typeof tool.id === 'string' && tool.id) call.id = tool.id;
            if (
              typeof tool.function?.name === 'string' &&
              tool.function.name &&
              !call.name
            )
              call.name = tool.function.name;
            if (typeof tool.function?.arguments === 'string') {
              call.raw =
                (typeof call.raw === 'string' ? call.raw : '') +
                tool.function.arguments;
            } else if (
              tool.function &&
              Object.prototype.hasOwnProperty.call(tool.function, 'arguments')
            ) {
              call.raw = tool.function.arguments;
            }
            calls.set(key, call);
          }
        }
      }
      if (options.maxToolCalls && calls.size > options.maxToolCalls) {
        for (const call of calls.values())
          call.protocolError = 'MULTIPLE_TOOL_CALLS';
      }
      if (options.requireToolCall && calls.size === 0) {
        calls.set('0:0', {
          id: '[missing]',
          name: [...allowedNames][0] || '[missing]',
          raw: undefined,
          protocolError: 'MISSING_TOOL_CALL',
        });
      }
      const invalid = [...calls.values()].flatMap(call => {
        const code = validate(call, allowedNames, responseSchemas);
        return code ? [{ call, code }] : [];
      });
      if (!invalid.length) {
        for (const call of calls.values()) {
          if (call.normalizedName)
            await report(
              diagnostic(
                call,
                'NORMALIZED_TOOL_NAME_ACCEPTED',
                'normalized',
                regenerations
              )
            );
          if (call.normalizedRaw)
            await report(
              diagnostic(
                call,
                'NORMALIZED_JSON_ACCEPTED',
                'normalized',
                regenerations
              )
            );
        }
        if (retried) {
          // 名称缺失/未知时不能要求重新生成同一个无效名字；合法工具的坏参数仍须修正原工具。
          const validCalls = [...calls.values()];
          const replacement = !allowedNames.has(retried.name)
            ? validCalls[0]
            : validCalls.find(call => call.name === retried!.name) ??
              // A fresh observation is safe: the invalid phone action remains unexecuted.
              (retried.name === 'phone_action'
                ? validCalls.find(call => call.name === 'phone_observe')
                : undefined);
          if (!replacement) {
            await report({
              ...diagnostic(
                retried,
                'REGENERATION_MISSING_PHONE_ACTION',
                'response',
                regenerations
              ),
              usage,
            });
            if (regenerations >= MAX_REGENERATIONS)
              stop({ code: 'REGENERATION_MISSING_PHONE_ACTION' });
            regenerations++;
            body.messages.push({
              role: 'user',
              content: retryInstruction(retried),
            });
            constrainRetry();
            continue;
          }
          const acceptedCode =
            replacement.name === 'phone_observe' &&
            retried.name === 'phone_action'
              ? 'REGENERATED_SAFE_OBSERVATION_ACCEPTED'
              : 'REGENERATED_ARGUMENTS_ACCEPTED';
          await report({
            ...diagnostic(retried, acceptedCode, 'regenerated', regenerations),
            replacementToolCallId: replacement.id,
          });
        }
        init.signal?.throwIfAborted();
        // 仅用同一轮、同一 choice/index 中模型实际返回的名字补首片段，不猜测工具或参数。
        // 参数分片和文本/usage/finish 事件保留；避免 provider 在首片段缺名时直接抛错。
        const normalizedWritten = new Set<string>();
        for (const { index, data } of frames) {
          let changed = false;
          for (const choice of data.choices || []) {
            for (const tool of choice.delta?.tool_calls || []) {
              const key = `${choice.index ?? 0}:${tool.index ?? 0}`;
              const complete = calls.get(key)!;
              if (tool.index === undefined || tool.index === null) {
                tool.index = 0;
                changed = true;
              }
              if (
                typeof tool.function?.name !== 'string' ||
                !tool.function.name
              ) {
                tool.function = { ...tool.function, name: complete.name };
                changed = true;
              }
              if (
                complete.normalizedName &&
                tool.function?.name !== complete.normalizedName
              ) {
                tool.function = {
                  ...tool.function,
                  name: complete.normalizedName,
                };
                changed = true;
              }
              if (!tool.id) {
                tool.id = complete.id;
                changed = true;
              }
              if (complete.normalizedRaw) {
                tool.function = {
                  ...tool.function,
                  arguments: normalizedWritten.has(key)
                    ? ''
                    : complete.normalizedRaw,
                };
                normalizedWritten.add(key);
                changed = true;
              }
            }
          }
          if (changed)
            lines[index] =
              'data: ' +
              JSON.stringify(data) +
              (lines[index].endsWith('\r') ? '\r' : '');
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
      for (const [i, { call, code }] of invalid.entries()) {
        await report({
          ...diagnostic(call, code, 'response', regenerations),
          ...(i === 0 ? { usage } : {}),
          ...(options.exactSchemaOutput && regenerations >= MAX_REGENERATIONS
            ? { recovery: 'non-stream-pending' as const }
            : {}),
        });
      }
      if (regenerations >= MAX_REGENERATIONS) {
        const { call, code } = invalid[0];
        if (!options.exactSchemaOutput)
          return stop({ code, jsonSyntaxIssue: call.jsonSyntaxIssue });
        const recovered = await recoverWithoutStreaming(call);
        if ('response' in recovered) return recovered.response;
        return stop(
          recovered.failure,
          recovered.failure.code === 'NON_STREAM_RECOVERY_UNAVAILABLE' ? '' : '非流式纠错后，'
        );
      }
      regenerations++;
      retried = invalid[0].call;
      body.messages.push({ role: 'user', content: retryInstruction(retried) });
      constrainRetry();
    }
  };
}
