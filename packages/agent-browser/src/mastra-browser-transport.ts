import { AgentBrowser } from '@mastra/agent-browser';
import { BrowserActionOutcomeUnknownError } from './agent-browser-transport';
import type { BrowserTransport } from './browser-tools';

type Manager = Awaited<ReturnType<AgentBrowser['getManagerForThread']>>;
const loopback = new Set(['127.0.0.1', 'localhost', '[::1]']);
const timeout = 10_000;

export interface MastraBrowserTransportOptions {
  /** A trusted, dedicated Chromium CDP endpoint with the standard /json/list discovery API. */
  cdpUrl: string;
  /** Exact page origins authorized for this task. */
  allowedOrigins: string[];
}

function allowedOrigins(origins: string[]) {
  if (!origins.length) throw new Error('At least one allowed origin is required.');
  return new Set(origins.map(origin => {
    const url = new URL(origin);
    if (url.origin !== origin || !(url.protocol === 'https:' || url.protocol === 'http:' && loopback.has(url.hostname))) {
      throw new Error(`Invalid allowed origin: ${origin}`);
    }
    return origin;
  }));
}

/** Drive a host-owned page via Mastra's browser provider and Koko's bounded tool interface. */
export function createMastraBrowserTransport(options: MastraBrowserTransportOptions): BrowserTransport & { close(): Promise<void> } {
  const allowed = allowedOrigins(options.allowedOrigins);
  const endpoint = new URL(options.cdpUrl);
  const secure = ['https:', 'wss:'].includes(endpoint.protocol);
  const local = ['http:', 'ws:'].includes(endpoint.protocol) && loopback.has(endpoint.hostname);
  if ((!secure && !local) || endpoint.username || endpoint.password || endpoint.hash) {
    throw new Error('Provide a trusted HTTPS, WSS, or loopback CDP endpoint without embedded user credentials.');
  }

  const browser = new AgentBrowser({ cdpUrl: endpoint.href, scope: 'shared', timeout });
  const discovery = new URL('/json/list', endpoint);
  discovery.protocol = local ? 'http:' : 'https:';
  discovery.search = endpoint.search;
  let binding: { manager: Manager; page: ReturnType<Manager['getPage']> } | undefined;
  let refs: Map<string, string> | undefined;
  let nextAlias = 1;
  let pageRevision = 0;
  let busy = false;
  let closed = false;

  function requireOrigin(value: string) {
    const url = new URL(value);
    if (url.username || url.password || !allowed.has(url.origin)) throw new Error('Browser page origin is outside this task.');
  }

  function checkFrameOrigins(page: ReturnType<Manager['getPage']>) {
    requireOrigin(page.url());
    for (const frame of page.frames()) {
      const url = frame.url();
      if (frame.parentFrame() && url && !['about:blank', 'about:srcdoc'].includes(url)) requireOrigin(url);
    }
  }

  function invalidateSnapshot() {
    pageRevision += 1;
    refs = undefined;
  }

  async function exclusive<T>(action: () => Promise<T>): Promise<T> {
    if (busy) throw new Error('Another Mastra browser operation is still active.');
    busy = true;
    try { return await action(); } finally { busy = false; }
  }

  async function bind(signal?: AbortSignal) {
    if (closed) throw new Error('Mastra browser session is closed.');
    if (!binding) {
      let candidates: Array<{ type?: string; id?: string }>;
      try {
        const response = await fetch(discovery, {
          redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]),
        });
        if (!response.ok) throw new Error('Discovery failed');
        const targets: unknown = await response.json();
        if (!Array.isArray(targets)) throw new Error('Invalid discovery response');
        candidates = targets.filter(target => target && typeof target === 'object' && target.type === 'page');
      } catch {
        signal?.throwIfAborted();
        throw new Error('Could not read the dedicated Mastra browser target list.');
      }
      if (candidates.length !== 1 || typeof candidates[0].id !== 'string') {
        throw new Error('The browser endpoint must provide exactly one existing task page.');
      }
      let manager: Manager;
      try {
        signal?.throwIfAborted();
        await browser.ensureReady();
        manager = await browser.getManagerForThread();
      } catch {
        signal?.throwIfAborted();
        throw new Error('Could not connect to the configured Mastra browser endpoint.');
      }
      if (manager.getPages().length !== 1) throw new Error('The browser endpoint must provide exactly one task page.');
      const page = manager.getPage();
      const session = await manager.getCDPSession();
      const { targetInfo } = await session.send('Target.getTargetInfo');
      if (targetInfo.targetId !== candidates[0].id || manager.getPage() !== page) {
        throw new Error('The host task page changed while the browser was connecting.');
      }
      page.on('framenavigated', invalidateSnapshot);
      page.on('frameattached', invalidateSnapshot);
      page.on('framedetached', invalidateSnapshot);
      binding = { manager, page };
    }
    verifyPage(binding);
    return binding;
  }

  function verifyPage({ manager, page }: NonNullable<typeof binding>) {
    if (page.isClosed() || manager.getPages().length !== 1 || manager.getPage() !== page) {
      refs = undefined;
      throw new Error('The browser endpoint no longer has the original dedicated task page.');
    }
  }

  return {
    capabilities: { snapshotPagination: false, snapshotScope: false },
    snapshot: (input, context) => exclusive(async () => {
      const signal = context?.signal;
      signal?.throwIfAborted();
      refs = undefined;
      if (input.offset !== undefined || input.cursor !== undefined || input.scope !== undefined) {
        throw new Error('The Mastra browser transport accepts only snapshot depth and view.');
      }
      const bound = await bind(signal);
      checkFrameOrigins(bound.page);
      signal?.throwIfAborted();
      const revision = pageRevision;
      const captured = await bound.manager.getSnapshot({
        interactive: input.view === 'interactive', compact: input.view === 'compact', depth: input.maxDepth,
      });
      verifyPage(bound);
      checkFrameOrigins(bound.page);
      if (pageRevision !== revision) throw new Error('The page navigated during observation. Take a new snapshot.');
      signal?.throwIfAborted();
      const aliases = new Map<string, string>();
      const snapshot = captured.tree.replace(/\[ref=((?:f\d+)?e\d+)\]/g, (match, nativeRef: string) => {
        if (!Object.hasOwn(captured.refs, nativeRef)) return match;
        const alias = `e${nextAlias++}`;
        aliases.set(alias, nativeRef);
        return `[ref=${alias}]`;
      });
      refs = aliases;
      return { snapshot };
    }),
    execute: (action, input, context) => exclusive(async () => {
      const signal = context?.signal;
      signal?.throwIfAborted();
      if (action === 'visualSnapshot') throw new Error('Visual grounding is unavailable with this transport.');
      const snapshotRefs = refs;
      refs = undefined;
      const revision = pageRevision;
      const target = action === 'goto' ? String(input.url) : undefined;
      if (target !== undefined) requireOrigin(target);
      const bound = await bind(signal);
      const { manager, page } = bound;
      if (target === undefined || page.url() !== 'about:blank') checkFrameOrigins(page);
      if (target === undefined && action !== 'screenshot' && (!snapshotRefs || pageRevision !== revision)) {
        throw new Error('Read a new browser snapshot before the next action.');
      }

      const ref = input.ref;
      if (['click', 'type', 'select'].includes(action) && ref === undefined) throw new Error(`Browser ${action} requires a fresh @e element ref.`);
      const nativeRef = typeof ref === 'string' && /^@e\d+$/.test(ref) ? snapshotRefs?.get(ref.slice(1)) : undefined;
      if (ref !== undefined && (!nativeRef || !Object.hasOwn(manager.getRefMap(), nativeRef))) {
        throw new Error('Expected a fresh @e element ref from the current page snapshot.');
      }
      const locator = nativeRef ? page.locator(`aria-ref=${nativeRef}`) : undefined;
      signal?.throwIfAborted();
      try {
        if (target !== undefined) await page.goto(target, { waitUntil: 'domcontentloaded', timeout });
        if (action === 'click') await locator!.click({ timeout });
        if (action === 'type') {
          const prefix = input.clear === false ? await locator!.inputValue({ timeout }) : '';
          await locator!.fill(prefix + String(input.text), { timeout });
        }
        if (action === 'select') {
          const selection = typeof input.index === 'number' ? { index: input.index } :
            typeof input.label === 'string' ? { label: input.label } : { value: String(input.value) };
          await locator!.selectOption(selection, { timeout });
        }
        if (action === 'scroll') {
          await locator?.hover({ timeout });
          const amount = Number(input.amount ?? 300);
          const delta = { up: [0, -amount], down: [0, amount], left: [-amount, 0], right: [amount, 0] };
          const [x, y] = delta[input.direction as keyof typeof delta];
          await page.mouse.wheel(x, y);
        }
        const png = action === 'screenshot' ? await page.screenshot({ fullPage: input.fullPage === true, timeout }) : undefined;
        verifyPage(bound);
        checkFrameOrigins(page);
        if (png && pageRevision !== revision) throw new Error('The page navigated during capture. Take a new screenshot.');
        signal?.throwIfAborted();
        if (png) return { success: true, imageDataUrl: `data:image/png;base64,${png.toString('base64')}` };
        return { success: true, url: page.url() };
      } catch (error) {
        if (signal?.aborted && action !== 'screenshot') throw new BrowserActionOutcomeUnknownError(action, error);
        throw error;
      }
    }),
    close: () => exclusive(async () => {
      closed = true;
      refs = undefined;
      binding?.page.off('framenavigated', invalidateSnapshot);
      binding?.page.off('frameattached', invalidateSnapshot);
      binding?.page.off('framedetached', invalidateSnapshot);
      await browser.close();
    }),
  };
}
