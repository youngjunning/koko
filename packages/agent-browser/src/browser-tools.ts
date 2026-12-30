import { z } from 'zod';

export const SNAPSHOT_SCOPE_DESCRIPTION =
  'Optional CSS selector for narrowing a snapshot, such as #task, .dialog, or [role="main"]. ' +
  'Do not pass visible text, element refs such as @e1, snapshot lines, or XPath-like paths.';

export interface BrowserSnapshot {
  snapshot: string;
  cursor?: string;
  nextOffset?: number | null;
}

/** The host owns tab binding, frame permissions, ref validity and action outcomes. */
export interface BrowserTransport {
  capabilities?: { snapshotPagination?: boolean; snapshotScope?: boolean; selectByIndex?: boolean; screenshot?: boolean };
  snapshot(input: { offset?: number; cursor?: string; scope?: string; view?: 'full' | 'interactive' | 'compact'; maxDepth?: number }, context?: { signal?: AbortSignal }): Promise<BrowserSnapshot>;
  execute(action: 'click' | 'type' | 'select' | 'scroll' | 'goto' | 'screenshot' | 'visualSnapshot', input: Record<string, unknown>, context?: { signal?: AbortSignal }): Promise<unknown>;
}

function defineTool<Input, Output>(definition: {
  id: string;
  description: string;
  inputSchema: z.ZodType<Input>;
  execute: (input: Input, context?: { abortSignal?: AbortSignal }) => Promise<Output>;
}) {
  return definition;
}

async function relay<T>(work: (context: { signal?: AbortSignal }) => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const result = await work({ signal });
  signal?.throwIfAborted();
  return result;
}

export function describeBrowserTools(transport: BrowserTransport) {
  const ref = z.string().regex(/^@e\d+$/);
  const snapshotSchema = z.object({ offset: z.number().int().min(0).optional(), cursor: z.string().optional(),
    scope: z.string().min(1).max(300).describe(SNAPSHOT_SCOPE_DESCRIPTION).optional(),
    view: z.enum(['full', 'interactive', 'compact']).optional(),
    maxDepth: z.number().int().min(0).max(20).optional() });
  const snapshotInput = snapshotSchema.omit({
    ...(transport.capabilities?.snapshotPagination === false && { offset: true, cursor: true }),
    ...(transport.capabilities?.snapshotScope === false && { scope: true }),
  });
  const limitedSnapshot = transport.capabilities?.snapshotPagination === false || transport.capabilities?.snapshotScope === false;
  const selectSchema = z.object({ ref, value: z.string().optional(), label: z.string().optional(),
    index: z.number().int().min(0).optional() });
  const selectInput = transport.capabilities?.selectByIndex === false ?
    selectSchema.omit({ index: true }).strict().refine(input => [input.value, input.label].filter(value => value !== undefined).length === 1,
      'Provide exactly one value or label.') :
    selectSchema.refine(input => [input.value, input.label, input.index].filter(value => value !== undefined).length === 1,
      'Provide exactly one value, label or index.');
  return {
    browser_snapshot: defineTool({
      id: 'browser_snapshot',
      description: 'Read an ARIA snapshot of the bound browser tab. Use interactive or compact view for long pages.' +
        (transport.capabilities?.snapshotScope === false ? '' : ' Use scope to inspect a CSS-selected area.') +
        (transport.capabilities?.snapshotPagination === false ? '' : ' Use nextOffset/cursor for later pages.') +
        ' A new capture invalidates earlier refs.',
      inputSchema: limitedSnapshot ? snapshotInput.strict() : snapshotInput,
      execute: (input, context) => relay(signal => transport.snapshot(input, signal), context?.abortSignal),
    }),
    browser_click: defineTool({
      id: 'browser_click', description: 'Click a fresh element ref from the latest snapshot.',
      inputSchema: z.object({ ref }), execute: (input, context) => relay(signal => transport.execute('click', input, signal), context?.abortSignal),
    }),
    browser_type: defineTool({
      id: 'browser_type', description: 'Replace the value of a fresh text input ref. Pass clear=false only when appending is explicitly required. Never put passwords or tokens in this tool.',
      inputSchema: z.object({ ref, text: z.string(), clear: z.boolean().describe('Defaults to replacing the current value. Set false only to append.').optional() }),
      execute: (input, context) => relay(signal => transport.execute('type', input, signal), context?.abortSignal),
    }),
    browser_select: defineTool({
      id: 'browser_select', description: 'Choose an option in a fresh select ref.',
      inputSchema: selectInput,
      execute: (input, context) => relay(signal => transport.execute('select', input, signal), context?.abortSignal),
    }),
    browser_scroll: defineTool({
      id: 'browser_scroll', description: 'Scroll the bound page or a fresh element ref.',
      inputSchema: z.object({ direction: z.enum(['up', 'down', 'left', 'right']), amount: z.number().positive().max(1500).optional(), ref: ref.optional() }),
      execute: (input, context) => relay(signal => transport.execute('scroll', input, signal), context?.abortSignal),
    }),
    browser_goto: defineTool({
      id: 'browser_goto', description: 'Navigate the bound browser tab to a host-authorized HTTPS or local loopback HTTP page.',
      inputSchema: z.object({ url: z.url().refine(value => {
        const target = new URL(value);
        return target.protocol === 'https:' || target.protocol === 'http:' &&
          ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname);
      }, 'Use HTTPS or local loopback HTTP.') }),
      execute: (input, context) => relay(signal => transport.execute('goto', input, signal), context?.abortSignal),
    }),
    ...(transport.capabilities?.screenshot === false ? {} : { browser_screenshot: defineTool({
      id: 'browser_screenshot', description: 'Capture the bound browser tab when the host permits it.',
      inputSchema: z.object({ fullPage: z.boolean().optional() }),
      execute: (input, context) => relay(signal => transport.execute('screenshot', input, signal), context?.abortSignal),
    }) }),
  };
}

export function describeVisualSnapshotTool(transport: BrowserTransport) {
  return defineTool({
    id: 'browser_visual_snapshot',
    description: 'When ARIA text is insufficient, see a numbered screenshot of the current foreground tab. Numbers map to fresh @e refs in this capture. Read the image, then click its ref. Only the main frame is annotated.',
    inputSchema: z.object({}),
    execute: async (_input, context) => {
      const result = await relay(signal => transport.execute('visualSnapshot', {}, signal), context?.abortSignal);
      if (!result || typeof result !== 'object') throw new Error('Visual snapshot did not return an image.');
      const data = result as { success?: boolean; imageDataUrl?: string; snapshot?: string };
      const match = data.imageDataUrl?.match(/^data:image\/(jpeg|png);base64,([A-Za-z0-9+/]+={0,2})$/);
      if (data.success !== true || !match || !data.snapshot) throw new Error('Visual snapshot did not return a valid image and refs.');
      return { content: [
        { type: 'text', text: data.snapshot },
        { type: 'image', data: match[2], mimeType: `image/${match[1]}` },
      ] };
    },
  });
}

export function assertDistinctToolNames(browserTools: object, taskTools: object) {
  const conflicts = Object.keys(taskTools).filter(name => Object.hasOwn(browserTools, name));
  if (conflicts.length) throw new Error(`Task tools cannot replace browser tools: ${conflicts.join(', ')}`);
}

export function browserInstructions(options: {
  transport: BrowserTransport;
  instructions?: string;
  visualGrounding?: boolean;
}) {
  return [
    '你在宿主绑定的浏览器标签页工作。先读取 DOM 派生 ARIA 快照，再使用当次元素引用执行动作。',
    ...(options.transport.capabilities?.snapshotPagination === false ?
      ['页面或语义变化时重新观察。'] : ['快照还有后续页面时，使用 nextOffset 和 cursor 继续读取。页面或语义变化时重新观察。']),
    ...(options.visualGrounding ? ['仅当文本快照无法区分目标时调用 browser_visual_snapshot；根据图像编号选择同次 @e 引用，页面变化后重新观察。'] : []),
    '工具成功只说明动作发出；任务是否完成，必须根据操作后的新页面或业务反馈判断。',
    options.instructions || '',
  ].filter(Boolean).join('\n');
}
