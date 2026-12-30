import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { BrowserTransport } from './mastra-agent';

const execFileAsync = promisify(execFile);
const refPattern = /^@e\d+$/;

interface Reply { success: boolean; data?: unknown; error?: string; code?: string }
type Invoke = (args: string[], signal?: AbortSignal) => Promise<Reply>;

export class BrowserActionOutcomeUnknownError extends Error {
  readonly resultUnknown = true;
  constructor(readonly action: string, cause: unknown) {
    super(`Browser ${action} was interrupted after dispatch; its page effect is unknown. Read a fresh snapshot before retrying.`, { cause });
    this.name = 'BrowserActionOutcomeUnknownError';
  }
}

export interface AgentBrowserTransportOptions {
  /** Exact origins this task may observe or navigate to. */
  allowedOrigins: string[];
  /** A dedicated agent-browser session; generated when omitted. */
  session?: string;
  /** The Vercel Labs agent-browser executable. It is not started until the first command. */
  binary?: string;
  /** Owned local browser engine supported by agent-browser. */
  engine?: 'chrome' | 'firefox';
  /** Useful for a host that owns process execution or a contract test. */
  invoke?: Invoke;
}

export function parseAgentBrowserOutput(output: string): Reply {
  let reply: unknown;
  try { reply = JSON.parse(output); } catch { throw new Error('agent-browser did not return JSON.'); }
  if (!reply || typeof reply !== 'object' || typeof (reply as Reply).success !== 'boolean')
    throw new Error('agent-browser returned an invalid response envelope.');
  return reply as Reply;
}

/** A direct browser driver for the same Mastra BrowserTransport used by extensions. */
export function createAgentBrowserTransport(options: AgentBrowserTransportOptions): BrowserTransport & { close(): Promise<void>; session: string } {
  if (!options.allowedOrigins?.length) throw new Error('At least one allowed origin is required.');
  const allowed = new Set(options.allowedOrigins.map(origin => {
    const url = new URL(origin);
    if (url.origin !== origin || !(url.protocol === 'https:' || url.protocol === 'http:' &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))
      throw new Error(`Invalid allowed origin: ${origin}`);
    return origin;
  }));
  const session = options.session || `koko-${randomUUID()}`;
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,100}$/.test(session)) throw new Error('Invalid agent-browser session name.');
  const binary = options.binary || 'agent-browser';
  let configFolder: string | undefined;
  async function isolatedConfig() {
    if (!configFolder) {
      configFolder = await mkdtemp(join(tmpdir(), 'koko-agent-browser-config-'));
      await writeFile(join(configFolder, 'config.json'), '{}\n', { mode: 0o600 });
    }
    return join(configFolder, 'config.json');
  }
  const invoke: Invoke = options.invoke || (async (args, signal) => {
    const config = await isolatedConfig();
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('AGENT_BROWSER_')));
    try {
      const { stdout } = await execFileAsync(binary, ['--config', config, '--session', session, '--json',
        ...(options.engine ? ['--engine', options.engine] : []), ...args],
        { signal, env, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
      return parseAgentBrowserOutput(stdout);
    } catch (error) {
      const output = (error as { stdout?: unknown }).stdout;
      if (typeof output === 'string' && output.trim()) return parseAgentBrowserOutput(output);
      throw error;
    }
  });
  let opened = false;
  let hasFreshSnapshot = false;
  let closed = false;
  let started = false;
  let busy = false;

  async function exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (busy) throw new Error('Another agent-browser command is still active.');
    busy = true;
    try { return await work(); } finally { busy = false; }
  }

  async function command(args: string[], signal?: AbortSignal): Promise<unknown> {
    if (closed) throw new Error('agent-browser session is closed.');
    signal?.throwIfAborted();
    started = true;
    const reply = await invoke(args, signal);
    signal?.throwIfAborted();
    if (reply.success !== true) throw new Error(`agent-browser ${args[0]} failed: ${reply.code || reply.error || 'unknown error'}`);
    return reply.data;
  }

  function requireAllowed(url: string) {
    if (!allowed.has(new URL(url).origin)) throw new Error(`Browser origin is outside this task: ${new URL(url).origin}`);
  }

  async function checkCurrentUrl(signal?: AbortSignal) {
    const data = await command(['get', 'url'], signal);
    const url = typeof data === 'string' ? data : data && typeof data === 'object' ?
      (data as { url?: string; value?: string }).url || (data as { value?: string }).value : undefined;
    if (!url) throw new Error('agent-browser did not return the current URL.');
    requireAllowed(url);
  }

  function requireSnapshot() {
    if (!opened) throw new Error('Open an allowed URL before observing or acting.');
    if (!hasFreshSnapshot) throw new Error('Read a new browser snapshot before the next action.');
  }

  return {
    session,
    capabilities: { snapshotPagination: false, selectByIndex: false },
    snapshot: (input, context) => exclusive(async () => {
      if (!opened) throw new Error('Open an allowed URL before observing.');
      hasFreshSnapshot = false;
      if (input.offset !== undefined || input.cursor !== undefined)
        throw new Error('agent-browser snapshots do not support offset or cursor.');
      await checkCurrentUrl(context?.signal);
      const args = ['snapshot'];
      if (input.view === 'interactive') args.push('-i');
      if (input.view === 'compact') args.push('-c');
      if (input.maxDepth !== undefined) args.push('-d', String(input.maxDepth));
      if (input.scope) args.push('-s', input.scope);
      const data = await command(args, context?.signal);
      if (!data || typeof data !== 'object' || typeof (data as { snapshot?: unknown }).snapshot !== 'string')
        throw new Error('agent-browser snapshot response has no snapshot text.');
      const reportedOrigin = (data as { origin?: unknown }).origin;
      if (typeof reportedOrigin === 'string') requireAllowed(reportedOrigin);
      await checkCurrentUrl(context?.signal);
      hasFreshSnapshot = true;
      return { snapshot: (data as { snapshot: string }).snapshot };
    }),
    execute: (action, input, context) => exclusive(async () => {
      const signal = context?.signal;
      if (action === 'goto') {
        const url = String(input.url);
        requireAllowed(url);
        hasFreshSnapshot = false;
        opened = true;
        try { await command(['open', url], signal); await checkCurrentUrl(signal); }
        catch (error) { if (signal?.aborted) throw new BrowserActionOutcomeUnknownError(action, error); throw error; }
        return { success: true, url };
      }
      requireSnapshot();
      hasFreshSnapshot = false;
      await checkCurrentUrl(signal);
      const ref = input.ref;
      if (ref !== undefined && (typeof ref !== 'string' || !refPattern.test(ref)))
        throw new Error('Expected a fresh @e element ref.');
      if (['click', 'type', 'select'].includes(action) && ref === undefined)
        throw new Error(`Browser ${action} requires a fresh @e element ref.`);
      let args: string[];
      switch (action) {
        case 'click': args = ['click', String(ref)]; break;
        case 'type': args = [input.clear === false ? 'type' : 'fill', String(ref), '--', String(input.text)]; break;
        case 'select':
          if (input.index !== undefined) throw new Error('agent-browser selection requires a value or label, not an index.');
          args = ['select', String(ref), '--by', input.label !== undefined ? 'label' : 'value', '--', String(input.label ?? input.value)];
          break;
        case 'scroll':
          args = ['scroll', String(input.direction), String(input.amount ?? 300)];
          if (ref) args.push('--selector', ref);
          break;
        case 'screenshot': {
          const file = join(tmpdir(), `koko-browser-${randomUUID()}.png`);
          try {
            await command(['screenshot', ...(input.fullPage ? ['--full'] : []), file], signal);
            await checkCurrentUrl(signal);
            const image = await readFile(file);
            if (image.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a')
              throw new Error('agent-browser screenshot was not PNG.');
            return { success: true, imageDataUrl: `data:image/png;base64,${image.toString('base64')}` };
          } finally { await unlink(file).catch(() => undefined); }
        }
        case 'visualSnapshot': throw new Error('Visual grounding is not available through this adapter yet.');
        default: throw new Error(`Unsupported browser action: ${action}`);
      }
      let data: unknown;
      try {
        data = await command(args, signal);
        await checkCurrentUrl(signal);
      } catch (error) {
        if (signal?.aborted) throw new BrowserActionOutcomeUnknownError(action, error);
        throw error;
      }
      return { success: true, result: data };
    }),
    close: () => exclusive(async () => {
      if (closed) return;
      try {
        if (started) await command(['close']);
        closed = true;
        opened = false;
        hasFreshSnapshot = false;
      } finally {
        if (configFolder) await rm(configFolder, { recursive: true, force: true });
        configFolder = undefined;
      }
    }),
  };
}
