/** Browser API objects are injected by the caller so the Agent never imports chrome or browser. */
import { PAGE_MESSAGE_VERSION, assertPageCommand, assertPageReply, assertPageRequest } from './message-json';

interface BrowserEvent<Listener extends (...args: never[]) => void> {
  addListener(listener: Listener): void;
  removeListener(listener: Listener): void;
}

export interface WebExtensionApi {
  tabs: {
    get(tabId: number): Promise<{ url?: string }>;
    update?(tabId: number, properties: { url: string }): Promise<{ url?: string }>;
    sendMessage(tabId: number, message: { type: string; protocolVersion: number; requestId: string; command: HostCommand }, options: { frameId: number }): Promise<HostReply & { protocolVersion: number; requestId: string }>;
    onUpdated?: BrowserEvent<(updatedTabId: number, change: { status?: string; url?: string }) => void>;
    onRemoved?: BrowserEvent<(removedTabId: number) => void>;
  };
  debugger?: {
    attach(target: { tabId: number }, protocolVersion: string): Promise<void>;
    sendCommand(target: { tabId: number }, method: string, params?: Record<string, unknown>): Promise<unknown>;
    detach(target: { tabId: number }): Promise<void>;
  };
  scripting?: {
    executeScript(input: { target: { tabId: number; frameIds?: number[] }; files: string[] }): Promise<Array<{ frameId: number; error?: unknown }>>;
  };
  webNavigation?: {
    getFrame(input: { tabId: number; frameId: number }): Promise<{ url?: string } | null>;
    onCommitted?: BrowserEvent<(details: { tabId: number; frameId: number; url?: string }) => void>;
  };
  permissions?: {
    contains(input: { origins: string[] }): Promise<boolean>;
    onRemoved?: BrowserEvent<(removed: { origins?: string[]; permissions?: string[] }) => void>;
  };
}

export interface HostCommand { kind: string; input?: Record<string, unknown>; [key: string]: unknown }
export interface HostReply { ok: boolean; result?: Record<string, unknown>; error?: string }
export type Availability = 'ready' | 'needs-site-permission' | 'blocked' | 'unsupported' | 'unknown';
export interface HostCapability { availability: Availability; source: 'tabs' | 'content-script' | 'scripting' | 'debugger'; reason?: string }
export type HostCapabilities = Record<'tab.bind' | 'tab.navigate' | 'tab.screenshot' | 'dom.snapshot' | 'dom.act' | 'scripting.inject', HostCapability>;

export interface WebExtensionHostOptions {
  api: WebExtensionApi;
  tabId: number;
  /** A frame discovered by the caller. Zero is the top document. */
  frameId?: number;
  /** Restricts the tab itself when the selected frame may have a different allowed origin. */
  isAllowedTopUrl?(url: string | undefined): boolean;
  isAllowedUrl(url: string | undefined): boolean;
  messageType: string;
  /** Packaged files must guard their own URL before page logic; navigation can race with the host's pre-injection bind. */
  injectionFiles?: string[];
  /** Persistent host permission expected by this caller. Temporary activeTab grants are not inferred. */
  permissionOrigins?: string[];
}

export function createWebExtensionHostSession(options: WebExtensionHostOptions) {
  const { api, tabId, frameId = 0, isAllowedUrl, isAllowedTopUrl = isAllowedUrl,
    messageType, injectionFiles = [], permissionOrigins = [] } = options;
  if (!Number.isInteger(tabId) || tabId <= 0) throw new Error('A valid task tab is required.');
  if (!Number.isInteger(frameId) || frameId < 0) throw new Error('A valid task frame is required.');
  if (frameId !== 0 && (!permissionOrigins.length || !api.permissions?.contains))
    throw new Error('A child frame requires persistent site permission checks.');
  let documentEpoch: string | undefined;
  let pendingNavigation: { sourceUrl: string; priorEpoch?: string } | undefined;
  let observedSnapshot = false;
  let requestSequence = 0;
  const sessionId = globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  let nextMessageId = 0;
  let closed = false;
  let activeScreenshot: { abort(): Promise<void> } | undefined;
  const subscriptions: Array<() => void> = [];
  let permissionProbe = Promise.resolve();
  let permissionGeneration = 0;

  function invalidate() {
    requestSequence++;
    documentEpoch = undefined;
    observedSnapshot = false;
    void activeScreenshot?.abort().catch(() => { /* The command reports debugger detach failure. */ });
  }

  async function hasSitePermission(tabUrl: string | undefined) {
    if (!api.permissions?.contains || !tabUrl) return false;
    const url = new URL(tabUrl);
    const patterns = [`${url.origin}/*`];
    // Firefox match patterns omit ports; Chrome can grant a particular port.
    if (url.port) patterns.push(`${url.protocol}//${url.hostname}/*`);
    let checked = false;
    for (const pattern of patterns) {
      try {
        const granted = await api.permissions.contains({ origins: [pattern] });
        checked = true;
        if (granted) return true;
      } catch { /* Try the browser-compatible host pattern. */ }
    }
    if (!checked) throw new Error('Task site permission could not be verified.');
    return false;
  }

  async function sitePermission(tabUrl: string | undefined) {
    for (;;) {
      const generation = permissionGeneration;
      await permissionProbe;
      const granted = await hasSitePermission(tabUrl);
      if (generation === permissionGeneration) return { granted, generation };
    }
  }

  async function requireSitePermission(tabUrl: string | undefined) {
    if (!permissionOrigins.length || !api.permissions?.contains) return permissionGeneration;
    let result: Awaited<ReturnType<typeof sitePermission>>;
    try { result = await sitePermission(tabUrl); }
    catch {
      invalidate();
      throw new Error('Task site permission could not be verified.');
    }
    if (!result.granted) {
      invalidate();
      throw new Error('Task site permission is not granted.');
    }
    return result.generation;
  }

  async function requireBoundPermission(bound: { url?: string; topUrl?: string }) {
    const generation = await requireSitePermission(bound.topUrl);
    if (frameId !== 0) {
      const frameGeneration = await requireSitePermission(bound.url);
      if (frameGeneration !== generation) {
        invalidate();
        throw new Error('Task frame permission changed during dispatch.');
      }
    }
    return generation;
  }

  async function bind() {
    if (closed) throw new Error('Browser host session is closed.');
    const tab = await api.tabs.get(tabId);
    if (!isAllowedTopUrl(tab?.url)) {
      documentEpoch = undefined;
      observedSnapshot = false;
      throw new Error('The bound tab is no longer an allowed task page.');
    }
    if (frameId === 0) return { ...tab, topUrl: tab.url };
    if (!api.webNavigation?.getFrame) throw new Error('This browser host cannot identify the task frame.');
    const frame = await api.webNavigation.getFrame({ tabId, frameId });
    if (!frame || !isAllowedUrl(frame.url)) {
      documentEpoch = undefined;
      observedSnapshot = false;
      throw new Error('The bound frame is no longer an allowed task page.');
    }
    return { url: frame.url, topUrl: tab.url };
  }

  async function screenshot(command: HostCommand): Promise<HostReply> {
    if (frameId !== 0) throw new Error('A tab screenshot cannot be attributed to one child frame.');
    if (activeScreenshot) throw new Error('A browser screenshot is still active.');
    const sequence = ++requestSequence;
    documentEpoch = undefined;
    observedSnapshot = false;
    if (command.input?.fullPage === true)
      throw new Error('The debugger screenshot path does not support fullPage.');
    if (!api.debugger) throw new Error('A tab-targeted screenshot is unavailable in this browser host.');
    const tab = await bind();
    const permissionAtCapture = await requireBoundPermission(tab);
    const target = { tabId };
    if (sequence !== requestSequence || closed || permissionAtCapture !== permissionGeneration)
      throw new Error('Browser command was superseded before capture.');
    const controller = new AbortController();
    let attached = false;
    let detachPromise: Promise<void> | undefined;
    const detach = () => {
      if (!attached) return Promise.resolve();
      return detachPromise ??= api.debugger!.detach(target);
    };
    const capture = { abort: async () => { controller.abort(new Error('Browser screenshot cancelled.')); await detach(); } };
    activeScreenshot = capture;
    const aborted = new Promise<never>((_resolve, reject) =>
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true }));
    const guarded = <T>(operation: Promise<T>): Promise<T> => Promise.race([operation, aborted]);
    const timeout = setTimeout(() => controller.abort(new Error('Browser screenshot timed out.')), 20_000);
    const captureCommand = async (method: string, params?: Record<string, unknown>) => {
      const generation = await guarded(requireBoundPermission(tab));
      if (controller.signal.aborted) throw controller.signal.reason;
      if (generation !== permissionGeneration || sequence !== requestSequence || closed)
        throw new Error('Browser command was superseded before capture.');
      return guarded(api.debugger!.sendCommand(target, method, params));
    };
    const attach = api.debugger.attach(target, '1.3').then(async () => {
      attached = true;
      if (controller.signal.aborted) await detach();
    });
    try {
      await guarded(attach);
      if (sequence !== requestSequence || closed) throw new Error('Browser command was superseded before capture.');
      await captureCommand('Page.enable');
      const frameBefore = mainFrame(await captureCommand('Page.getFrameTree'));
      if (frameBefore.url !== tab.url || !isAllowedTopUrl(frameBefore.url))
        throw new Error('The debugger target is no longer the bound task document.');
      if (sequence !== requestSequence || closed) throw new Error('Browser command was superseded before capture.');
      const captured = await captureCommand('Page.captureScreenshot', { format: 'png', fromSurface: true });
      const frameAfter = mainFrame(await captureCommand('Page.getFrameTree'));
      const after = await bind();
      const permissionAtReturn = await guarded(requireBoundPermission(after));
      if (controller.signal.aborted) throw controller.signal.reason;
      if (sequence !== requestSequence || closed || after.url !== tab.url ||
          permissionAtReturn !== permissionGeneration ||
          frameAfter.url !== frameBefore.url || frameAfter.id !== frameBefore.id ||
          frameAfter.loaderId !== frameBefore.loaderId)
        throw new Error('The bound task document changed during screenshot capture.');
      const data = captured && typeof captured === 'object' ? (captured as { data?: unknown }).data : undefined;
      if (typeof data !== 'string' || data.length > 7 * 1024 * 1024 ||
          !/^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(data))
        throw new Error('The browser host did not return a PNG screenshot.');
      return { ok: true, result: { success: true, imageDataUrl: `data:image/png;base64,${data}` } };
    } finally {
      clearTimeout(timeout);
      if (attached) {
        await detach();
        if (activeScreenshot === capture) activeScreenshot = undefined;
      } else {
        // A cancelled attach may still succeed later. Keep the lease until its cleanup finishes.
        void attach.then(() => {
          if (activeScreenshot === capture) activeScreenshot = undefined;
        }, () => {
          if (!attached && activeScreenshot === capture) activeScreenshot = undefined;
        });
      }
    }
  }

  function mainFrame(value: unknown): { id: string; loaderId: string; url: string } {
    const frame = value && typeof value === 'object' ?
      (value as { frameTree?: { frame?: { id?: unknown; loaderId?: unknown; url?: unknown } } }).frameTree?.frame : undefined;
    if (typeof frame?.id !== 'string' || !frame.id || typeof frame.loaderId !== 'string' || !frame.loaderId ||
        typeof frame.url !== 'string' || !frame.url)
      throw new Error('The debugger did not return a stable main-frame identity.');
    return frame as { id: string; loaderId: string; url: string };
  }

  async function send(command: HostCommand): Promise<HostReply> {
    if (closed) throw new Error('Browser host session is closed.');
    assertPageCommand(command);
    if (command?.kind === 'screenshot') return screenshot(command);
    if (command?.kind === 'goto') {
      if (frameId !== 0) throw new Error('A frame session cannot navigate the whole task tab.');
      let url: URL | undefined;
      try { if (typeof command.input?.url === 'string') url = new URL(command.input.url); }
      catch { /* Invalid URLs are not navigation targets. */ }
      if (!url || !/^https?:$/.test(url.protocol) || !isAllowedTopUrl(url.href))
        throw new Error('Navigation target is outside the allowed browser scope.');
      if (!api.tabs.update) throw new Error('This browser host cannot navigate the bound tab.');
      const sequence = ++requestSequence;
      const priorEpoch = documentEpoch;
      documentEpoch = undefined;
      observedSnapshot = false;
      const tab = await bind();
      const permissionAtDispatch = await requireBoundPermission(tab);
      if (sequence !== requestSequence || closed || permissionAtDispatch !== permissionGeneration)
        throw new Error('Browser command was superseded before dispatch.');
      if (tab.url === url.href) return { ok: true, result: { dispatched: false, alreadyThere: true } };
      pendingNavigation = { sourceUrl: tab.url || '', priorEpoch };
      // tabs.update confirms dispatch, not page load or business success. The next snapshot binds the new document.
      await api.tabs.update(tabId, { url: url.href });
      // A snapshot taken while navigation was in flight may still describe the old document.
      requestSequence++;
      documentEpoch = undefined;
      observedSnapshot = false;
      if (closed) throw new Error('Browser host session closed after navigation dispatch; the page outcome is unknown.');
      return { ok: true, result: { dispatched: true } };
    }
    const sequence = ++requestSequence;
    const snapshot = command?.kind === 'snapshot';
    const expectedDocumentEpoch = documentEpoch;
    documentEpoch = undefined;
    if (snapshot) observedSnapshot = false;
    if (!snapshot && !expectedDocumentEpoch) throw new Error('Read a fresh snapshot before acting.');
    const boundTab = await bind();
    const permissionAtDispatch = await requireBoundPermission(boundTab);
    if (sequence !== requestSequence || closed || permissionAtDispatch !== permissionGeneration)
      throw new Error('Browser command was superseded before dispatch.');
    const requestId = `${sessionId}:${++nextMessageId}`;
    const message = { type: messageType, protocolVersion: PAGE_MESSAGE_VERSION, requestId,
      command: snapshot ? command : { ...command, expectedDocumentEpoch } };
    assertPageRequest(message, messageType);
    let reply: HostReply & { protocolVersion: number; requestId: string };
    try {
      reply = await api.tabs.sendMessage(tabId, message, { frameId });
    } catch (error) {
      // A failed action may already have taken effect. Only a read-only snapshot can be retried.
      if (!snapshot)
        throw new Error('Browser action reply was lost; the page outcome is unknown. Read a fresh snapshot.', { cause: error });
      if (!api.scripting?.executeScript || injectionFiles.length === 0) throw error;
      const reinjectionTab = await bind();
      const permissionAtInjection = await requireBoundPermission(reinjectionTab);
      if (sequence !== requestSequence || closed || permissionAtInjection !== permissionGeneration)
        throw new Error('Browser command was superseded before dispatch.');
      const injected = await api.scripting.executeScript({
        target: frameId === 0 ? { tabId } : { tabId, frameIds: [frameId] }, files: injectionFiles,
      });
      if (!Array.isArray(injected) || !injected.some(result => result.frameId === frameId && !result.error))
        throw new Error(frameId === 0 ? 'The task page main frame was not injected.' :
          'The bound task frame was not injected.');
      const injectedTab = await bind();
      const permissionAtRetry = await requireBoundPermission(injectedTab);
      if (sequence !== requestSequence || closed || permissionAtRetry !== permissionGeneration)
        throw new Error('Browser command was superseded before dispatch.');
      reply = await api.tabs.sendMessage(tabId, message, { frameId });
    }
    if (closed) throw new Error('Browser host session is closed.');
    await permissionProbe;
    if (!snapshot && sequence !== requestSequence)
      throw new Error('Browser action was interrupted; the page outcome is unknown. Read a fresh snapshot.');
    if (reply?.protocolVersion !== PAGE_MESSAGE_VERSION)
      throw new Error(snapshot ? 'Browser page protocol mismatch. Reload the extension, refresh the task page, and read a fresh snapshot.' :
        'Browser page protocol mismatch after an action; the page outcome is unknown. Reload the extension, refresh the task page, and read a fresh snapshot.');
    try { assertPageReply(reply); }
    catch (error) {
      throw new Error(snapshot ? 'Browser snapshot reply is invalid. Read a fresh snapshot.' :
        'Browser action reply is invalid; the page outcome is unknown. Read a fresh snapshot.', { cause: error });
    }
    if (reply.requestId !== requestId)
      throw new Error(snapshot ? 'Browser snapshot reply did not match its request. Read a fresh snapshot.' :
        'Browser action reply did not match its request; the page outcome is unknown. Read a fresh snapshot.');
    const { protocolVersion: _protocolVersion, requestId: _requestId, ...publicReply } = reply;
    if (!snapshot || !publicReply.ok) return publicReply;
    const result = publicReply.result;
    if (typeof result?.documentEpoch !== 'string' || !result.documentEpoch)
      throw new Error('The task page did not return a document identity.');
    const documentUrl = result.documentUrl;
    if (typeof documentUrl !== 'string' || !(frameId === 0 ? isAllowedTopUrl(documentUrl) : isAllowedUrl(documentUrl)))
      throw new Error('The task page did not return an allowed document URL.');
    const observedTab = await bind();
    const permissionAtReturn = await requireBoundPermission(observedTab);
    const confirmedTab = await bind();
    if (sequence !== requestSequence || permissionAtReturn !== permissionGeneration)
      throw new Error('Browser snapshot was superseded by a newer command.');
    if (confirmedTab.topUrl !== boundTab.topUrl || confirmedTab.topUrl !== observedTab.topUrl ||
        confirmedTab.url !== observedTab.url || confirmedTab.url !== documentUrl)
      throw new Error(frameId === 0 ? 'The bound tab changed while the snapshot was captured.' :
        'The bound task frame changed while the snapshot was captured.');
    if (pendingNavigation) {
      if (documentUrl === pendingNavigation.sourceUrl &&
          (!pendingNavigation.priorEpoch || result.documentEpoch === pendingNavigation.priorEpoch))
        throw new Error('Navigation has not reached a new document; retry the snapshot.');
      pendingNavigation = undefined;
    }
    documentEpoch = result.documentEpoch;
    observedSnapshot = true;
    const { documentEpoch: _epoch, documentUrl: _url, ...publicResult } = result;
    return { ...publicReply, result: publicResult };
  }

  async function capabilities(): Promise<HostCapabilities> {
    let tabError: string | undefined;
    let tab: { url?: string; topUrl?: string } | undefined;
    try { tab = await bind(); } catch (error) { tabError = error instanceof Error ? error.message : String(error); }
    let permission: Availability = 'unknown';
    if (!tabError && permissionOrigins.length && api.permissions?.contains) {
      try {
        const top = await sitePermission(tab?.topUrl);
        const frame = frameId === 0 ? top : await sitePermission(tab?.url);
        permission = top.granted && frame.granted && top.generation === frame.generation ? 'ready' : 'needs-site-permission';
      }
      catch { permission = 'unknown'; }
    }
    if (permission === 'needs-site-permission') { requestSequence++; documentEpoch = undefined; observedSnapshot = false; }
    const unavailable: HostCapability = { availability: 'blocked', source: 'tabs', reason: tabError };
    return {
      'tab.bind': tabError ? unavailable : { availability: 'ready', source: 'tabs' },
      'tab.navigate': frameId !== 0 ? { availability: 'unsupported', source: 'tabs' } : tabError ? unavailable : api.tabs.update
        ? { availability: 'ready', source: 'tabs' } : { availability: 'unsupported', source: 'tabs' },
      'tab.screenshot': frameId !== 0 ? { availability: 'unsupported', source: 'debugger' } : tabError ? unavailable : api.debugger
        ? { availability: 'unknown', source: 'debugger', reason: 'Chrome debugger permission, target attachment and frame identity are checked at call time.' }
        : { availability: 'unsupported', source: 'debugger' },
      'dom.snapshot': tabError ? unavailable : permission === 'needs-site-permission'
        ? { availability: permission, source: 'content-script', reason: 'Grant access to the task site.' }
        : { availability: observedSnapshot ? 'ready' : 'unknown', source: 'content-script',
          reason: observedSnapshot ? undefined : 'A snapshot has not yet confirmed the content script.' },
      'dom.act': tabError ? unavailable : permission === 'needs-site-permission'
        ? { availability: permission, source: 'content-script', reason: 'Grant access to the task site.' }
        : { availability: documentEpoch ? 'ready' : 'blocked', source: 'content-script',
          reason: documentEpoch ? undefined : 'Read a fresh snapshot before acting.' },
      'scripting.inject': { availability: api.scripting?.executeScript ? 'unknown' : 'unsupported', source: 'scripting',
        reason: api.scripting?.executeScript ? 'Injection permission and frame result must be checked at call time.' : undefined },
    };
  }

  async function cancelPending() {
    invalidate();
    await activeScreenshot?.abort();
  }

  function close() {
    closed = true;
    pendingNavigation = undefined;
    for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
    return cancelPending();
  }

  if (api.tabs.onUpdated) {
    const onUpdated = (updatedTabId: number, change: { status?: string; url?: string }) => {
      if (updatedTabId === tabId && (change.status === 'loading' || typeof change.url === 'string')) invalidate();
    };
    api.tabs.onUpdated.addListener(onUpdated);
    subscriptions.push(() => api.tabs.onUpdated?.removeListener(onUpdated));
  }
  if (api.tabs.onRemoved) {
    const onRemoved = (removedTabId: number) => { if (removedTabId === tabId) void close().catch(() => {}); };
    api.tabs.onRemoved.addListener(onRemoved);
    subscriptions.push(() => api.tabs.onRemoved?.removeListener(onRemoved));
  }
  if (api.webNavigation?.onCommitted) {
    const onCommitted = (details: { tabId: number; frameId: number }) => {
      if (details.tabId === tabId && (details.frameId === 0 || details.frameId === frameId)) invalidate();
    };
    api.webNavigation.onCommitted.addListener(onCommitted);
    subscriptions.push(() => api.webNavigation?.onCommitted?.removeListener(onCommitted));
  }
  if (permissionOrigins.length && api.permissions?.onRemoved) {
    const onRemoved = () => {
      permissionGeneration++;
      permissionProbe = permissionProbe.then(async () => {
        try {
          const tab = await bind();
          if (!await hasSitePermission(tab.topUrl) || frameId !== 0 && !await hasSitePermission(tab.url)) invalidate();
        } catch { invalidate(); }
      });
    };
    api.permissions.onRemoved.addListener(onRemoved);
    subscriptions.push(() => api.permissions?.onRemoved?.removeListener(onRemoved));
  }

  return Object.freeze({ bind, send, capabilities, cancelPending,
    identity: () => ({ tabId, frameId, documentEpoch }),
    close,
  });
}
