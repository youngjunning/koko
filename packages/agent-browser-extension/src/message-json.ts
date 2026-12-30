/** The same data contract is used before sending and after receiving WebExtension messages. */
export const PAGE_MESSAGE_VERSION = 2;
/** Application limit for a page request or reply, independent of browser transport limits. */
export const PAGE_MESSAGE_MAX_BYTES = 1024 * 1024;

export function assertJsonValue(value: unknown, path = 'message'): void {
  const ancestors = new Set<object>();
  let visited = 0;
  let bytes = 0;
  function addBytes(count: number): void {
    bytes += count;
    if (bytes > PAGE_MESSAGE_MAX_BYTES) throw new Error(`${path} exceeds the browser page message byte limit.`);
  }
  function addString(value: string): void {
    addBytes(2); // JSON quotation marks.
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index);
      if (code === 34 || code === 92 || code === 8 || code === 9 || code === 10 || code === 12 || code === 13)
        addBytes(2);
      else if (code < 32) addBytes(6);
      else if (code < 128) addBytes(1);
      else if (code < 2048) addBytes(2);
      else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length &&
          value.charCodeAt(index + 1) >= 0xdc00 && value.charCodeAt(index + 1) <= 0xdfff) {
        addBytes(4);
        index++;
      } else if (code >= 0xd800 && code <= 0xdfff) addBytes(6); // Lone surrogates are escaped.
      else addBytes(3);
    }
  }
  function visit(item: unknown, at: string, depth: number): void {
    if (++visited > 100_000 || depth > 64) throw new Error(`${at} exceeds the browser message JSON limits.`);
    if (item === null) { addBytes(4); return; }
    if (typeof item === 'string') { addString(item); return; }
    if (typeof item === 'boolean') { addBytes(item ? 4 : 5); return; }
    if (typeof item === 'number' && Number.isFinite(item)) { addBytes(String(item).length); return; }
    if (typeof item !== 'object') throw new Error(`${at} must contain only JSON values.`);
    let prototype: object | null = item;
    let prototypeDepth = 0;
    while (prototype) {
      if (++prototypeDepth > 64) throw new Error(`${at} has an unsupported prototype chain.`);
      if (Object.getOwnPropertyDescriptor(prototype, 'toJSON'))
        throw new Error(`${at} cannot define or inherit toJSON.`);
      prototype = Object.getPrototypeOf(prototype);
    }
    if (ancestors.has(item)) throw new Error(`${at} contains a circular reference.`);
    ancestors.add(item);
    if (Array.isArray(item)) {
      addBytes(2); // Brackets.
      for (const key of Reflect.ownKeys(item)) {
        if (key === 'length') continue;
        if (typeof key !== 'string' || !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= item.length)
          throw new Error(`${at} contains a non-JSON array property.`);
      }
      for (let index = 0; index < item.length; index++) {
        if (index) addBytes(1); // Comma.
        const entry = Object.getOwnPropertyDescriptor(item, String(index));
        if (!entry || !entry.enumerable || !('value' in entry))
          throw new Error(`${at}[${index}] must be a JSON value, not a hole or accessor.`);
        visit(entry.value, `${at}[${index}]`, depth + 1);
      }
    } else {
      addBytes(2); // Braces.
      const prototype = Object.getPrototypeOf(item);
      if (prototype !== null && Object.getPrototypeOf(prototype) !== null)
        throw new Error(`${at} must be a plain JSON object.`);
      let first = true;
      for (const key of Reflect.ownKeys(item)) {
        if (typeof key !== 'string') throw new Error(`${at} contains a symbol key.`);
        const entry = Object.getOwnPropertyDescriptor(item, key);
        if (!entry?.enumerable || !('value' in entry))
          throw new Error(`${at}.${key} must be an enumerable JSON value.`);
        if (!first) addBytes(1); // Comma.
        first = false;
        addString(key);
        addBytes(1); // Colon.
        visit(entry.value, `${at}.${key}`, depth + 1);
      }
    }
    ancestors.delete(item);
  }
  visit(value, path, 0);
}

function assertRecord(value: unknown, path: string): asserts value is Record<string, unknown> {
  assertJsonValue(value, path);
  if (!value || Array.isArray(value) || typeof value !== 'object')
    throw new Error(`${path} must be a JSON object.`);
}

function assertFields(value: Record<string, unknown>, allowed: readonly string[], path: string): void {
  const unexpected = Object.keys(value).find(key => !allowed.includes(key));
  if (unexpected) throw new Error(`${path}.${unexpected} is not supported by this browser protocol.`);
}

function assertRef(value: unknown): boolean {
  return typeof value === 'string' && /^@e[1-9]\d*$/.test(value);
}

export function assertPageCommand(command: unknown): void {
  assertRecord(command, 'Browser command');
  assertFields(command, ['id', 'kind', 'input', 'expectedDocumentEpoch'], 'Browser command');
  if (command.id !== undefined && (typeof command.id !== 'string' || !/^[a-zA-Z0-9:-]{1,128}$/.test(command.id)))
    throw new Error('Browser command ID is invalid.');
  const kind = command.kind;
  if (typeof kind !== 'string' || !['snapshot', 'click', 'type', 'select', 'scroll', 'goto', 'screenshot'].includes(kind))
    throw new Error('Browser command kind is not supported.');
  if (command.expectedDocumentEpoch !== undefined &&
      (!['click', 'type', 'select', 'scroll'].includes(kind) ||
        typeof command.expectedDocumentEpoch !== 'string' || !command.expectedDocumentEpoch))
    throw new Error('Browser action document identity is invalid.');
  if (command.input === undefined) {
    if (kind === 'snapshot' || kind === 'screenshot') return;
    throw new Error('Browser command input is required.');
  }
  assertRecord(command.input, 'Browser command input');
  const input = command.input;
  if (kind === 'snapshot') {
    assertFields(input, ['view', 'scope', 'maxDepth'], 'Browser command input');
    if (input.view !== undefined && (typeof input.view !== 'string' || !['full', 'interactive', 'compact'].includes(input.view)) ||
        input.scope !== undefined && (typeof input.scope !== 'string' || !input.scope || input.scope.length > 300) ||
        input.maxDepth !== undefined && (!Number.isInteger(input.maxDepth) || (input.maxDepth as number) < 0 || (input.maxDepth as number) > 20))
      throw new Error('Browser snapshot input is invalid.');
  } else if (kind === 'screenshot') {
    assertFields(input, ['fullPage'], 'Browser command input');
    if (input.fullPage !== undefined && typeof input.fullPage !== 'boolean')
      throw new Error('Browser screenshot input is invalid.');
  } else if (kind === 'goto') {
    assertFields(input, ['url'], 'Browser command input');
    if (typeof input.url !== 'string' || !input.url) throw new Error('Browser navigation URL is invalid.');
  } else {
    assertFields(input, kind === 'click' ? ['ref'] : kind === 'type' ? ['ref', 'text', 'clear'] :
      kind === 'select' ? ['ref', 'value', 'label', 'index'] : ['ref', 'direction', 'amount'], 'Browser command input');
    if ((kind !== 'scroll' || input.ref !== undefined) && !assertRef(input.ref))
      throw new Error('Browser action requires a valid element ref.');
    if (kind === 'type' && (typeof input.text !== 'string' ||
        input.clear !== undefined && typeof input.clear !== 'boolean')) throw new Error('Browser type input is invalid.');
    if (kind === 'select' && ([input.value, input.label, input.index].filter(value => value !== undefined).length !== 1 ||
        input.value !== undefined && typeof input.value !== 'string' ||
        input.label !== undefined && typeof input.label !== 'string' ||
        input.index !== undefined && (!Number.isInteger(input.index) || (input.index as number) < 0)))
      throw new Error('Browser select input is invalid.');
    if (kind === 'scroll' && (typeof input.direction !== 'string' ||
        !['up', 'down', 'left', 'right'].includes(input.direction) ||
        input.amount !== undefined && (typeof input.amount !== 'number' || input.amount <= 0 || input.amount > 1500)))
      throw new Error('Browser scroll input is invalid.');
  }
}

export function assertPageRequest(request: unknown, messageType: string): void {
  assertRecord(request, 'Browser page request');
  if (request.type !== messageType || request.protocolVersion !== PAGE_MESSAGE_VERSION ||
      typeof request.requestId !== 'string' || !/^[a-zA-Z0-9:-]{1,128}$/.test(request.requestId))
    throw new Error('Browser page request requires the current protocol version, type and request ID.');
  assertPageCommand(request.command);
  const command = request.command as Record<string, unknown>;
  if (['click', 'type', 'select', 'scroll'].includes(command.kind as string) &&
      typeof command.expectedDocumentEpoch !== 'string')
    throw new Error('Browser page action requires a document identity.');
}

export function assertPageReply(reply: unknown): void {
  assertRecord(reply, 'Browser page reply');
  if (reply.protocolVersion !== PAGE_MESSAGE_VERSION ||
      typeof reply.requestId !== 'string' || !/^[a-zA-Z0-9:-]{1,128}$/.test(reply.requestId) ||
      typeof reply.ok !== 'boolean')
    throw new Error('Browser page reply requires the current protocol version, request ID and status.');
  if (reply.ok) {
    assertRecord(reply.result, 'Browser page result');
    if ('error' in reply) throw new Error('Successful browser page reply cannot contain an error.');
  } else {
    if (typeof reply.error !== 'string' || !reply.error || 'result' in reply)
      throw new Error('Failed browser page reply requires an error without a result.');
  }
}
