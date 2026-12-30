export interface PhoneAgentToolCall {
  id: string;
  type?: 'function';
  function?: { name?: string; arguments?: string };
}

export interface PhoneAgentMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: PhoneAgentToolCall[];
  tool_call_id?: string;
}

export interface PhoneAgentCompletion {
  message: { content?: string | null; tool_calls?: PhoneAgentToolCall[] };
  usage?: Record<string, number | undefined>;
}

export interface PhoneAgentRequest {
  messages: PhoneAgentMessage[];
  tools: readonly unknown[];
  signal?: AbortSignal;
  step: number;
}

export interface PhoneDeviceLease {
  leaseId: string;
  deviceId: string;
  providerId: string;
  expiresAt?: string;
}

export interface PhoneProviderContext {
  lease: PhoneDeviceLease;
  signal?: AbortSignal;
  step: number;
}

export interface PhoneSnapshot {
  token: string;
  hierarchy: string;
  appId?: string;
}

export interface PhoneActionResult { success: true }
export interface PhoneScreenshot { mimeType: 'image/png' | 'image/jpeg'; dataBase64: string }

export interface PhoneDeviceProvider {
  readonly id: string;
  openApp(input: { appId: string }, context: PhoneProviderContext): Promise<PhoneActionResult & { appId: string }>;
  snapshot(input: Record<string, never>, context: PhoneProviderContext): Promise<PhoneSnapshot>;
  tap(input: { snapshotToken: string; ref: string }, context: PhoneProviderContext): Promise<PhoneActionResult>;
  type(input: { snapshotToken: string; ref: string; text: string; clear?: boolean }, context: PhoneProviderContext): Promise<PhoneActionResult>;
  swipe(input: { direction: 'up' | 'down' | 'left' | 'right' }, context: PhoneProviderContext): Promise<PhoneActionResult>;
  screenshot(input: Record<string, never>, context: PhoneProviderContext): Promise<PhoneScreenshot>;
}

export interface PhoneAgentRuntimeOptions {
  instructions: string;
  lease: PhoneDeviceLease;
  provider: PhoneDeviceProvider;
  complete(request: PhoneAgentRequest): Promise<PhoneAgentCompletion>;
  maxSteps?: number;
}

export const PHONE_TOOL_DEFINITIONS = Object.freeze([
  { type: 'function', function: { name: 'phone_open_app', description: 'Open an installed app on the leased phone.', parameters: { type: 'object', properties: { appId: { type: 'string' } }, required: ['appId'], additionalProperties: false } } },
  { type: 'function', function: { name: 'phone_snapshot', description: 'Read a fresh UI hierarchy from the leased phone.', parameters: { type: 'object', properties: {}, additionalProperties: false } } },
  { type: 'function', function: { name: 'phone_tap', description: 'Tap a target from the named fresh phone snapshot.', parameters: { type: 'object', properties: { snapshotToken: { type: 'string' }, ref: { type: 'string' } }, required: ['snapshotToken', 'ref'], additionalProperties: false } } },
  { type: 'function', function: { name: 'phone_type', description: 'Type ordinary non-secret text into a target from the named fresh snapshot.', parameters: { type: 'object', properties: { snapshotToken: { type: 'string' }, ref: { type: 'string' }, text: { type: 'string' }, clear: { type: 'boolean' } }, required: ['snapshotToken', 'ref', 'text'], additionalProperties: false } } },
  { type: 'function', function: { name: 'phone_swipe', description: 'Swipe the leased phone in one direction.', parameters: { type: 'object', properties: { direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] } }, required: ['direction'], additionalProperties: false } } },
  { type: 'function', function: { name: 'phone_screenshot', description: 'Capture a screenshot when the provider and host policy allow it.', parameters: { type: 'object', properties: {}, additionalProperties: false } } },
]);

type PhoneToolName = 'phone_open_app' | 'phone_snapshot' | 'phone_tap' | 'phone_type' | 'phone_swipe' | 'phone_screenshot';

function requiredString(input: Record<string, unknown>, key: string) {
  const value = input[key];
  if (typeof value !== 'string' || !value) throw new Error(`Phone tool input requires ${key}.`);
  return value;
}

function parseToolCall(call: PhoneAgentToolCall) {
  if (typeof call.id !== 'string' || !call.id) throw new Error('The model returned a phone tool call without an id.');
  const name = call.function?.name;
  if (!name) throw new Error('The model returned a phone tool call without a name.');
  let input: unknown;
  try { input = JSON.parse(call.function?.arguments || '{}'); }
  catch { throw new Error(`The model returned invalid JSON for ${name}.`); }
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new Error(`The model returned a non-object input for ${name}.`);
  return { name: name as PhoneToolName, input: input as Record<string, unknown> };
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error || 'Unknown phone tool error.');
}

function isAbortError(error: unknown) {
  return !!error && typeof error === 'object' &&
    ((error as { name?: unknown }).name === 'AbortError' || (error as { code?: unknown }).code === 'ABORT_ERR');
}

async function executeProvider(provider: PhoneDeviceProvider, lease: PhoneDeviceLease,
  name: PhoneToolName, input: Record<string, unknown>, context: { signal?: AbortSignal; step: number }) {
  const providerContext = { ...context, lease };
  switch (name) {
    case 'phone_open_app': return provider.openApp({ appId: requiredString(input, 'appId') }, providerContext);
    case 'phone_snapshot': return provider.snapshot({}, providerContext);
    case 'phone_tap': return provider.tap({ snapshotToken: requiredString(input, 'snapshotToken'), ref: requiredString(input, 'ref') }, providerContext);
    case 'phone_type': {
      const clear = input.clear;
      if (clear !== undefined && typeof clear !== 'boolean') throw new Error('Phone tool input clear must be a boolean.');
      return provider.type({ snapshotToken: requiredString(input, 'snapshotToken'), ref: requiredString(input, 'ref'),
        text: requiredString(input, 'text'), ...(clear === undefined ? {} : { clear }) }, providerContext);
    }
    case 'phone_swipe': {
      const direction = requiredString(input, 'direction');
      if (!['up', 'down', 'left', 'right'].includes(direction)) throw new Error('Phone tool input direction is invalid.');
      return provider.swipe({ direction: direction as 'up' | 'down' | 'left' | 'right' }, providerContext);
    }
    case 'phone_screenshot': return provider.screenshot({}, providerContext);
  }
}

export function createPhoneAgentRuntime(options: PhoneAgentRuntimeOptions) {
  if (!options || typeof options.instructions !== 'string' || !options.lease || !options.provider ||
      typeof options.provider.id !== 'string' || !options.provider.id || typeof options.complete !== 'function')
    throw new Error('Invalid Phone Agent runtime options.');
  if (options.lease.providerId !== options.provider.id)
    throw new Error('Phone Agent lease provider does not match the configured provider.');
  const allowed = new Set(PHONE_TOOL_DEFINITIONS.map(tool => tool.function.name));
  const maxSteps = options.maxSteps ?? 30;
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 1000)
    throw new Error('Invalid Phone Agent maxSteps.');

  return Object.freeze({
    async generate(prompt: string, generateOptions: { signal?: AbortSignal } = {}) {
      if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('Phone Agent prompt is required.');
      const messages: PhoneAgentMessage[] = [
        { role: 'system', content: options.instructions },
        { role: 'user', content: prompt },
      ];
      const usage: Record<string, number> = {};
      for (let step = 0; step < maxSteps; step++) {
        generateOptions.signal?.throwIfAborted();
        const completion = await options.complete({ messages: [...messages], tools: PHONE_TOOL_DEFINITIONS,
          signal: generateOptions.signal, step });
        for (const [key, value] of Object.entries(completion.usage || {}))
          if (typeof value === 'number') usage[key] = (usage[key] || 0) + value;
        const answer = completion.message || {};
        const calls = answer.tool_calls || [];
        messages.push({ role: 'assistant', content: answer.content ?? null, tool_calls: calls.length ? calls : undefined });
        if (!calls.length) {
          generateOptions.signal?.throwIfAborted();
          if (typeof answer.content !== 'string' || !answer.content.trim())
            throw new Error('Phone Agent returned neither a tool call nor a final answer.');
          return { text: answer.content, steps: step + 1, usage };
        }
        for (const call of calls) {
          generateOptions.signal?.throwIfAborted();
          let result: unknown;
          try {
            const parsed = parseToolCall(call);
            if (!allowed.has(parsed.name)) throw new Error(`Phone tool is not authorized: ${parsed.name}`);
            result = await executeProvider(options.provider, options.lease, parsed.name, parsed.input,
              { signal: generateOptions.signal, step });
            generateOptions.signal?.throwIfAborted();
          } catch (error) {
            if (generateOptions.signal?.aborted) generateOptions.signal.throwIfAborted();
            if (isAbortError(error)) throw error;
            result = { success: false, error: errorMessage(error) };
          }
          messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
        }
      }
      throw new Error(`Phone Agent exceeded ${maxSteps} steps.`);
    },
  });
}
