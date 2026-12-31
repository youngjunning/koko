import http from 'node:http';
import { URL } from 'node:url';
import { randomBytes } from 'node:crypto';
import type { Browser, BrowserContext, Page, Request } from 'playwright-core';
import type Client from '@alicloud/eds-aic20230930';
import { BatchGetAcpConnectionTicketRequest, DescribeAndroidInstancesRequest } from '@alicloud/eds-aic20230930';
import { launchWyaStreamBrowser, type WyaStreamBrowserHost } from './stream-browser';
import { parseEcpStreamReply } from './ecp-stream-reply';
import { EcpStreamCommandError, type EcpStreamFailureReason } from './ecp-stream-error';

type StreamDiagnostics = Record<string, string | number | boolean | undefined>;
type StreamContext = { taskId?: string; phoneSessionId?: string };

export interface WyaStreamOptions {
  browserHost(): WyaStreamBrowserHost<Browser>;
  cleanupBrowserDirectory?(directory?: string): Promise<void>;
  createClient(): Pick<Client, 'describeAndroidInstances' | 'batchGetAcpConnectionTicket'>;
  bizRegionId: string;
  assets: { script: string; containerHtml: string };
  debug?(): boolean;
  diagnose?(event: string, fields: StreamDiagnostics, error?: unknown): void;
}

const createStreamMetrics = () => ({
    mode: 'server-web-sdk',
    connectMs: 0,
    ticketMs: 0,
    browserMs: 0,
    browserLaunchMs: 0,
    browserAttachMs: 0,
    prepareMs: 0,
    contextMs: 0,
    assetMs: 0,
    assetAbsoluteTargetCount: 0,
    assetNotFoundCount: 0,
    assetRoutedMainCount: 0,
    assetRoutedContainerCount: 0,
    navigationMs: 0,
    mainDocumentStatus: 0,
    iframeRepaired: false,
    channelMs: 0,
    commands: 0,
    captures: 0,
    commandMs: 0,
    captureMs: 0,
  });

export interface WyaStreamSession {
  readonly instanceId: string;
  readonly metrics: ReturnType<typeof createStreamMetrics>;
  execute(command: string, timeoutMs?: number): Promise<string>;
  capture(): Promise<Buffer>;
  close(): Promise<void>;
}

export function createWyaStreamConnector(options: WyaStreamOptions): {
  connect(instanceId: string, diagnosticContext?: StreamContext): Promise<WyaStreamSession>;
} {
  let browserPromise: Promise<Browser> | undefined;
  let activeBrowser: Browser | undefined;
  let chromiumDirectory: string | undefined;
  let browserUsers = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  interface PendingEcpReply {
    resolve: (raw: string) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }
  const SDK_CHANNEL_TIMEOUT_MS = 12000;
  const ALIYUN_CLOUD_PHONE_CARRIER_HTML = '<!doctype html><meta charset="utf-8"><iframe id="phone" style="width:720px;height:1280px"></iframe>';
  type EcpReplyWindow = typeof window & {
    __ecpReplies?: Map<string, PendingEcpReply>;
  };

  function diagnose(event: string, fields: StreamDiagnostics, error?: unknown) {
    try {
      options.diagnose?.(event, fields, error);
    } catch {
      // A diagnostics sink must not interrupt resource cleanup or replace the transport error.
    }
  }

  async function bounded<T>(
    operation: Promise<T>,
    milliseconds: number,
    code: string
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<T>((_, reject) => {
          timer = setTimeout(() => reject(new Error(code)), milliseconds);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  async function closeContext(context: BrowserContext) {
    try {
      await bounded(context.close(), 5000, 'ALIYUN_CLOUD_PHONE_STREAM_CONTEXT_CLOSE_TIMEOUT');
    } catch (error) {
      // Close only our own unresponsive carrier when no other lease uses it.
      if (browserUsers === 1) {
        const old = browserPromise;
        browserPromise = undefined;
        activeBrowser = undefined;
        const oldDirectory = chromiumDirectory;
        chromiumDirectory = undefined;
        // Playwright's browser.close() waits for its graceful close or kills the
        // child process after its own timeout. Do not remove its files earlier.
        let stopped = false;
        try {
          await old?.then(browser => browser.close());
          stopped = true;
        } catch {
          console.warn('[aliyunCloudPhone browser close failed]');
        }
        if (stopped) await options.cleanupBrowserDirectory?.(oldDirectory);
      }
      throw error;
    }
  }

  async function stopSdkSession(page: Page) {
    await bounded(page.evaluate(() => {
      const session = (window as any).__ecp;
      if (session && typeof session.stop === 'function') return session.stop();
    }), 3000, 'ALIYUN_CLOUD_PHONE_STREAM_SDK_STOP_TIMEOUT');
  }

  async function acquireBrowser(
    record?: (phase: 'launch' | 'attach', ms: number) => void
  ): Promise<Browser> {
    clearTimeout(idleTimer);
    browserUsers++;
    try {
      if (!browserPromise) {
        browserPromise = (async () => {
          const { browser, directory, launchMs } = await launchWyaStreamBrowser(options.browserHost());
          chromiumDirectory = directory;
          record?.('launch', launchMs);
          activeBrowser = browser;
          browser.on('disconnected', () => {
            if (activeBrowser !== browser) return;
            activeBrowser = undefined;
            browserPromise = undefined;
            const oldDirectory = chromiumDirectory;
            chromiumDirectory = undefined;
            void options.cleanupBrowserDirectory?.(oldDirectory);
            if (browserUsers > 0)
              console.warn('[aliyunCloudPhone browser disconnected]');
          });
          return browser;
        })().catch((error: unknown) => {
          browserPromise = undefined;
          throw error;
        });
      }
      return await browserPromise;
    } catch (error) {
      releaseBrowser();
      throw error;
    }
  }
  function releaseBrowser() {
    browserUsers--;
    if (browserUsers === 0) {
      idleTimer = setTimeout(() => {
        const old = browserPromise;
        const oldDirectory = chromiumDirectory;
        browserPromise = undefined;
        activeBrowser = undefined;
        chromiumDirectory = undefined;
        void old
          ?.then(async browser => {
            try {
              await browser.close();
            } finally {
              await options.cleanupBrowserDirectory?.(oldDirectory);
            }
          })
          .catch(() => undefined);
      }, 30000);
      idleTimer.unref();
    }
  }

  /** Nonce-protected loopback assets only. Tickets stay in the private browser context. */
  async function createAssetServer() {
    const prefix = '/' + randomBytes(24).toString('hex') + '/';
    const stats = { absoluteTargetCount: 0, notFoundCount: 0,
      routedMainCount: 0, routedContainerCount: 0 };
    const server = http.createServer((req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const assets: Record<string, [string, string]> = {
        [prefix]: ['text/html', ALIYUN_CLOUD_PHONE_CARRIER_HTML],
        [prefix + 'WuyingWebSDK.js']: ['application/javascript', options.assets.script],
        [prefix + 'sdk/ASP/container.html']: ['text/html', options.assets.containerHtml],
      };
      const target = req.url || '';
      const absolute = /^https?:\/\//i.test(target);
      if (absolute) stats.absoluteTargetCount++;
      let pathname = '';
      try {
        if (absolute) {
          const parsed = new URL(target);
          const address = server.address();
          if (parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1' &&
            address && typeof address !== 'string' && parsed.port === String(address.port))
            pathname = parsed.pathname;
        } else if (target.startsWith('/') && !target.startsWith('//')) {
          pathname = new URL(target, 'http://127.0.0.1').pathname;
        }
      }
      catch { /* Unparseable targets are rejected below. */ }
      const asset = assets[pathname];
      if (!asset) {
        stats.notFoundCount++;
        res.writeHead(404);
        res.end();
        return;
      }
      res.setHeader('Content-Type', asset[0]);
      res.end(asset[1]);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('ALIYUN_CLOUD_PHONE_STREAM_ASSET_SERVER_FAILED');
    return { server, url: `http://127.0.0.1:${address.port}${prefix}`, stats };
  }

  async function getConnection(instanceId: string) {
    const client = options.createClient();
    let ticketStage = 'instance-describe';
    try {
      const described = await client.describeAndroidInstances(
        new DescribeAndroidInstancesRequest({
          bizRegionId: options.bizRegionId,
          androidInstanceIds: [instanceId],
          maxResults: 1,
        })
      );
      const instance = described.body?.instanceModel?.find(
        item => item.androidInstanceId === instanceId
      );
      if (!instance?.androidInstanceGroupId) throw new Error('missing group');
      let model: any;
      ticketStage = 'connection-ticket';
      for (let i = 0; i < 8; i++) {
        const result = await client.batchGetAcpConnectionTicket(
          new BatchGetAcpConnectionTicketRequest({
            instanceGroupId: instance.androidInstanceGroupId,
            ...(model?.taskId
              ? { instanceTasks: [{ instanceId, taskId: model.taskId }] }
              : { instanceIds: [instanceId] }),
          })
        );
        model = result.body?.instanceConnectionModels?.find(
          item => item.instanceId === instanceId
        );
        if (model?.ticket) return model;
        if (model?.errorCode) break;
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      throw new Error('no ticket');
    } catch (error) {
      const failure = new Error('ALIYUN_CLOUD_PHONE_STREAM_TICKET_FAILED');
      Object.assign(failure, { cause: error, stage: ticketStage });
      throw failure;
    }
  }

  class EcpStreamSession {
    private queue = Promise.resolve();
    private closed = false;
    private failure?: EcpStreamCommandError;
    private lastRequestId = 0;
    readonly metrics = createStreamMetrics();
    private constructor(
      private context: BrowserContext,
      private page: Page,
      private server: http.Server,
      readonly instanceId: string
    ) {}

    static async connect(
      instanceId: string,
      diagnosticContext: StreamContext = {}
    ): Promise<EcpStreamSession> {
      if (!/^acp-[a-zA-Z0-9]+$/.test(instanceId))
        throw new Error('ALIYUN_CLOUD_PHONE_STREAM_INVALID_INSTANCE');
      const start = Date.now();
      let ticketMs = 0;
      let browserMs = 0;
      let browserLaunchMs = 0;
      let browserAttachMs = 0;
      let contextMs = 0;
      let assetMs = 0;
      let navigationMs = 0;
      const timed = async <T>(
        operation: () => Promise<T>,
        record: (ms: number) => void
      ) => {
        const began = Date.now();
        try {
          return await operation();
        } finally {
          record(Date.now() - began);
        }
      };
      let stage = 'CONTEXT';
      let context: BrowserContext | undefined;
      let asset: Awaited<ReturnType<typeof createAssetServer>> | undefined;
      const pending = new Set<Request>();
      let pageErrorCount = 0;
      let requestFailedCount = 0;
      const transportSignals = {
        httpErrorCount: 0, localHttpErrorCount: 0,
        remoteHttpErrorCount: 0, containerRequestCount: 0,
        containerResponseStatus: 0,
        frameNavigationCount: 0, websocketCount: 0,
        websocketFrameCount: 0, websocketCloseCount: 0,
        websocketErrorCount: 0, consoleErrorCount: 0,
        consoleResourceErrorCount: 0, consoleSdkValidationErrorCount: 0,
        sdkStartErrorCount: 0, sdkStartNullTargetCount: 0,
        mainDocumentStatus: 0,
      };
      let browserAcquired = false;
      const cleanupPrepared = async () => {
        if (context) await closeContext(context).catch(() => undefined);
        asset?.server.close();
        if (browserAcquired) releaseBrowser();
      };
      // The browser can prepare its private SDK page while OpenAPI fetches the
      // ticket. No device channel starts until both branches are ready.
      // eslint-disable-next-line node/no-unsupported-features/es-builtins -- package.json configures Node.js 22.
      const [ticketResult, browserResult] = await Promise.allSettled([
        timed(
          () => getConnection(instanceId),
          ms => {
            ticketMs = ms;
          }
        ),
        (async () => {
          const browser = await timed(
            () => acquireBrowser((phase, ms) => {
              if (phase === 'launch') browserLaunchMs = ms;
              else browserAttachMs = ms;
            }),
            ms => {
              browserMs = ms;
            }
          );
          browserAcquired = true;
          const contextStarted = Date.now();
          context = await browser.newContext({
            viewport: { width: 800, height: 1400 },
          });
          context.setDefaultTimeout(45000);
          const page = await context.newPage();
          contextMs = Date.now() - contextStarted;
          page.on('request', request => {
            pending.add(request);
            try {
              const requestUrl = new URL(request.url());
              if (asset && requestUrl.origin === new URL(asset.url).origin &&
                  requestUrl.pathname.endsWith('/sdk/ASP/container.html'))
                transportSignals.containerRequestCount++;
            } catch { /* Only counts are retained. */ }
          });
          page.on('requestfinished', request => pending.delete(request));
          page.on('requestfailed', request => {
            pending.delete(request);
            requestFailedCount++;
          });
          page.on('pageerror', () => { pageErrorCount++; });
          page.on('console', message => {
            if (message.type() === 'log' && message.text().startsWith('start error:')) {
              transportSignals.sdkStartErrorCount++;
              if (/Cannot read properties of null \(reading ['"]appendChild['"]\)/.test(message.text()))
                transportSignals.sdkStartNullTargetCount++;
            }
            if (message.type() !== 'error') return;
            transportSignals.consoleErrorCount++;
            const value = message.text();
            if (/Failed to load resource|net::ERR_/.test(value))
              transportSignals.consoleResourceErrorCount++;
            if (/Missing required param|param is null|missing_required|invalid_value|SessionParam/.test(value))
              transportSignals.consoleSdkValidationErrorCount++;
          });
          page.on('framenavigated', () => { transportSignals.frameNavigationCount++; });
          page.on('response', response => {
            const status = response.status();
            if (status >= 400) transportSignals.httpErrorCount++;
            try {
              const responseUrl = new URL(response.url());
              if (status >= 400) {
                if (asset && responseUrl.origin === new URL(asset.url).origin)
                  transportSignals.localHttpErrorCount++;
                else transportSignals.remoteHttpErrorCount++;
              }
              if (asset && responseUrl.origin === new URL(asset.url).origin &&
                  responseUrl.pathname.endsWith('/sdk/ASP/container.html'))
                transportSignals.containerResponseStatus = status;
            } catch { /* Only numeric status is retained. */ }
          });
          page.on('websocket', socket => {
            transportSignals.websocketCount++;
            socket.on('framereceived', () => { transportSignals.websocketFrameCount++; });
            socket.on('close', () => { transportSignals.websocketCloseCount++; });
            socket.on('socketerror', () => { transportSignals.websocketErrorCount++; });
          });
          if (options.debug?.() === true) {
            page.on('requestfailed', request =>
              console.warn(
                '[aliyunCloudPhone stream network]',
                new URL(request.url()).hostname,
                request.failure()?.errorText
              )
            );
            page.on('console', msg => {
              if (/Connection state changed/.test(msg.text()))
                console.warn('[aliyunCloudPhone stream channel]', msg.text().slice(0, 120));
            });
          }
          stage = 'ASSETS';
          const assetStarted = Date.now();
          asset = await createAssetServer();
          assetMs = Date.now() - assetStarted;
          stage = 'NAVIGATION';
          const navigationStarted = Date.now();
          // Browser proxy routing can return 404 before the loopback server sees
          // the request. Fulfill only this context's nonce-protected SDK assets.
          await page.route(asset.url, async route => {
            asset!.stats.routedMainCount++;
            await route.fulfill({ status: 200, contentType: 'text/html', body: ALIYUN_CLOUD_PHONE_CARRIER_HTML });
          });
          const containerPattern = new RegExp('^' + asset.url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') +
            'sdk/ASP/container\\.html(?:\\?.*)?$');
          await page.route(containerPattern, async route => {
            asset!.stats.routedContainerCount++;
            await route.fulfill({ status: 200, contentType: 'text/html', body: options.assets.containerHtml });
          });
          const navigationResponse = await page.goto(asset.url, {
            waitUntil: 'domcontentloaded',
            timeout: 15000,
          });
          transportSignals.mainDocumentStatus = navigationResponse?.status() || 0;
          if (transportSignals.mainDocumentStatus !== 200)
            throw Object.assign(new Error('ALIYUN_CLOUD_PHONE_STREAM_ASSET_MAIN_BAD_STATUS'), {
              statusCode: transportSignals.mainDocumentStatus,
            });
          stage = 'SDK_LOAD';
          await page.addScriptTag({ content: options.assets.script });
          navigationMs = Date.now() - navigationStarted;
          return page;
        })(),
      ]);
      if (browserResult.status === 'rejected' || ticketResult.status === 'rejected') {
        await cleanupPrepared();
        for (const [branch, result] of [
          ['browser', browserResult], ['ticket', ticketResult],
        ] as const) {
          if (result.status !== 'rejected') continue;
          diagnose('aliyun_cloud_phone_stream_connect_failed', {
            ...diagnosticContext,
            instanceId,
            branch,
            elapsedMs: Date.now() - start,
            ticketMs,
            browserMs,
            browserLaunchMs,
            contextMs,
            assetMs,
            navigationMs,
            mainDocumentStatus: transportSignals.mainDocumentStatus,
            assetAbsoluteTargetCount: asset?.stats.absoluteTargetCount || 0,
            assetNotFoundCount: asset?.stats.notFoundCount || 0,
            assetRoutedMainCount: asset?.stats.routedMainCount || 0,
            assetRoutedContainerCount: asset?.stats.routedContainerCount || 0,
          }, result.reason);
        }
        if (browserResult.status === 'rejected')
          throw Object.assign(browserResult.reason instanceof Error
            ? browserResult.reason : new Error('ALIYUN_CLOUD_PHONE_STREAM_CONNECT_FAILED'), {
            streamBranch: 'browser', streamStage: stage,
            streamSignals: { ...transportSignals,
              assetAbsoluteTargetCount: asset?.stats.absoluteTargetCount || 0,
              assetNotFoundCount: asset?.stats.notFoundCount || 0,
              assetRoutedMainCount: asset?.stats.routedMainCount || 0,
              assetRoutedContainerCount: asset?.stats.routedContainerCount || 0 },
          });
        throw Object.assign((ticketResult as PromiseRejectedResult).reason instanceof Error
          ? (ticketResult as PromiseRejectedResult).reason
          : new Error('ALIYUN_CLOUD_PHONE_STREAM_TICKET_FAILED'), { streamBranch: 'ticket' });
      }
      const connection = ticketResult.value;
      const page = browserResult.value;
      const prepareMs = Date.now() - start;
      try {
        // DOM readiness is already established; verify the channel and file
        // transfer before handing the device to the agent.
        stage = 'SDK_CHANNEL';
        const channelStarted = Date.now();
        const sdkReady = await bounded(
          page.evaluate(
            (c: any) =>
              new Promise<{ iframeRepaired: boolean }>((resolve, reject) => {
                const sdk = (window as any).Wuying;
                if (!sdk?.WebSDK?.createSession)
                  return reject(new Error('ALIYUN_CLOUD_PHONE_SDK_GLOBAL_MISSING'));
                // The vendored SDK swallows a missing inline target in start().
                // Restore this private carrier before handing it to the SDK.
                let target = document.getElementById('phone');
                const iframeRepaired = !(target instanceof HTMLIFrameElement);
                if (iframeRepaired) {
                  if (!document.body)
                    return reject(new Error('ALIYUN_CLOUD_PHONE_SDK_IFRAME_DOCUMENT_MISSING'));
                  target?.remove();
                  target = document.createElement('iframe');
                  target.id = 'phone';
                  target.style.width = '720px';
                  target.style.height = '1280px';
                  document.body.appendChild(target);
                }
                const session = sdk.WebSDK.createSession('appstream', {
                  openType: 'inline',
                  iframeId: 'phone',
                  resourceType: 'local',
                  connectType: 'app',
                  userInfo: { ticket: c.ticket },
                  appInfo: {
                    appInstanceId: c.appInstanceId,
                    appInstanceGroupId: c.appInstanceGroupId,
                    loginRegionId: 'cn-hangzhou',
                    productType: 'AndroidCloud',
                    osType: 'Android',
                    connectionProperties: JSON.stringify({ authMode: 'Session' }),
                    connConfig: {
                      disableCamera: true,
                      disableAudio: true,
                      disableOrientation: true,
                      enableFileUpload: false,
                      enableFileDownload: false,
                      resolutionAdaptive: false,
                      decodeType: 2,
                    },
                  },
                  regionId: 'cn-hangzhou',
                  lyncChannelConfig: [{ lyncChannelName: 'lync_adb_shell' }],
                  uiConfig: { toolbar: { visible: false } },
                });
                (window as any).__ecp = session;
                const readiness = {
                  connected: false, channelReady: false, filePanelReady: false,
                  errorSeen: false, disconnected: false,
                  started: false, iframeRepaired,
                };
                (window as any).__ecpReadiness = readiness;
                const replies = new Map<string, PendingEcpReply>();
                (window as EcpReplyWindow).__ecpReplies = replies;
                const timer = setTimeout(
                  () => reject(new Error('connect timeout')),
                  c.channelTimeoutMs
                );
                let channelReady = false;
                let filePanelReady = false;
                let repliesInstalled = false;
                let navigationVerified = false;
                const installReplies = () => {
                  if (!navigationVerified || !channelReady || !filePanelReady || repliesInstalled)
                    return;
                  repliesInstalled = true;
                  session.addLyncListener(
                    'lync_adb_shell',
                    'onReceivedLyncData',
                    (data: unknown) => {
                      const value =
                        data && typeof data === 'object' && 'value_' in data
                          ? data.value_
                          : data;
                      let raw = '';
                      if (typeof value === 'string') raw = value;
                      else if (
                        Object.prototype.toString.call(value) ===
                        '[object String]'
                      ) {
                        try {
                          raw = String.prototype.valueOf.call(value);
                        } catch {
                          return;
                        }
                      }
                      let packet: unknown;
                      try {
                        packet = JSON.parse(raw);
                      } catch {
                        return;
                      }
                      if (
                        !packet ||
                        typeof packet !== 'object' ||
                        !('id' in packet) ||
                        !['string', 'number'].includes(typeof packet.id)
                      )
                        return;
                      const id = String(packet.id),
                        pending = replies.get(id);
                      if (!pending) return;
                      replies.delete(id);
                      clearTimeout(pending.timer);
                      pending.resolve(raw);
                    }
                  );
                  clearTimeout(timer);
                  resolve({ iframeRepaired });
                };
                // The SDK file panel installs its own shell listener during startup.
                // Wait for its availability event before taking ownership of replies.
                session.getFileTransformInfo((event: string) => {
                  if (event === 'fileTransferAvailable') {
                    filePanelReady = true;
                    readiness.filePanelReady = true;
                    installReplies();
                  }
                });
                session.addHandle('onConnected', () => {
                  readiness.connected = true;
                  session.addLyncListener(
                    'lync_adb_shell',
                    'onConnectionStateChange',
                    (state: unknown) => {
                      if (state === true) {
                        channelReady = true;
                        readiness.channelReady = true;
                        installReplies();
                      }
                    }
                  );
                });
                session.addHandle('onDisConnected', () => {
                  readiness.disconnected = true;
                  (window as any).__ecpDisconnected = true;
                  clearTimeout(timer);
                  for (const pending of replies.values()) {
                    clearTimeout(pending.timer);
                    pending.reject(new Error('ALIYUN_CLOUD_PHONE_SDK_DISCONNECTED'));
                  }
                  replies.clear();
                  reject(new Error('ALIYUN_CLOUD_PHONE_SDK_DISCONNECTED'));
                });
                session.addHandle('onError', () => { readiness.errorSeen = true; });
                session.start();
                readiness.started = true;
                const startedFrame = document.getElementById('phone');
                if (!(startedFrame instanceof HTMLIFrameElement) ||
                    !startedFrame.getAttribute('src')) {
                  clearTimeout(timer);
                  reject(new Error('ALIYUN_CLOUD_PHONE_SDK_IFRAME_NOT_NAVIGATED'));
                  return;
                }
                navigationVerified = true;
                installReplies();
              }),
            {
              ticket: connection.ticket,
              appInstanceId: connection.appInstanceId,
              appInstanceGroupId: connection.appInstanceGroupId,
              channelTimeoutMs: SDK_CHANNEL_TIMEOUT_MS,
            }
          ),
          SDK_CHANNEL_TIMEOUT_MS + 5000,
          'ALIYUN_CLOUD_PHONE_STREAM_CONNECT_TIMEOUT'
        );
        if (sdkReady?.iframeRepaired)
          diagnose('aliyun_cloud_phone_stream_iframe_repaired', {
            ...diagnosticContext, instanceId,
            mainDocumentStatus: transportSignals.mainDocumentStatus,
          });
        const session = new EcpStreamSession(
          context!,
          page,
          asset!.server,
          instanceId
        );
        session.metrics.connectMs = Date.now() - start;
        session.metrics.ticketMs = ticketMs;
        session.metrics.browserMs = browserMs;
        session.metrics.browserLaunchMs = browserLaunchMs;
        session.metrics.browserAttachMs = browserAttachMs;
        session.metrics.prepareMs = prepareMs;
        session.metrics.contextMs = contextMs;
        session.metrics.assetMs = assetMs;
        session.metrics.assetAbsoluteTargetCount = asset!.stats.absoluteTargetCount;
        session.metrics.assetNotFoundCount = asset!.stats.notFoundCount;
        session.metrics.assetRoutedMainCount = asset!.stats.routedMainCount;
        session.metrics.assetRoutedContainerCount = asset!.stats.routedContainerCount;
        session.metrics.navigationMs = navigationMs;
        session.metrics.mainDocumentStatus = transportSignals.mainDocumentStatus;
        session.metrics.iframeRepaired = sdkReady?.iframeRepaired === true;
        session.metrics.channelMs = Date.now() - channelStarted;
        return session;
      } catch (error) {
        const rawReadiness = stage === 'SDK_CHANNEL'
          ? await bounded(page.evaluate(() => {
            const readiness = (window as any).__ecpReadiness;
            const iframe = typeof document === 'undefined' ? null : document.getElementById('phone');
            const src = iframe?.getAttribute('src');
            let iframeSrcLocalContainer = false;
            try {
              const url = new URL(src || '', window.location.href);
              iframeSrcLocalContainer = !!src && url.origin === window.location.origin &&
                url.pathname.endsWith('/sdk/ASP/container.html');
            } catch { /* Only booleans are retained. */ }
            return { ...readiness, iframePresent: !!iframe,
              iframeSrcSet: !!src, iframeSrcLocalContainer };
          }), 1500,
            'ALIYUN_CLOUD_PHONE_STREAM_READINESS_READ_TIMEOUT').catch(() => undefined)
          : undefined;
        const readiness = rawReadiness && typeof rawReadiness === 'object'
          ? {
            connected: (rawReadiness as any).connected === true,
            channelReady: (rawReadiness as any).channelReady === true,
            filePanelReady: (rawReadiness as any).filePanelReady === true,
            errorSeen: (rawReadiness as any).errorSeen === true,
            disconnected: (rawReadiness as any).disconnected === true,
            started: (rawReadiness as any).started === true,
            iframeRepaired: (rawReadiness as any).iframeRepaired === true,
            iframePresent: (rawReadiness as any).iframePresent === true,
            iframeSrcSet: (rawReadiness as any).iframeSrcSet === true,
            iframeSrcLocalContainer: (rawReadiness as any).iframeSrcLocalContainer === true,
          } : undefined;
        const pendingHostCount = new Set([...pending].map(request => {
          try { return new URL(request.url()).hostname; }
          catch { return 'invalid'; }
        })).size;
        await stopSdkSession(page).catch(stopError => {
          diagnose('aliyun_cloud_phone_stream_sdk_stop_failed', {
            ...diagnosticContext, instanceId, stage,
          }, stopError);
        });
        await cleanupPrepared();
        const message = error instanceof Error ? error.message : '';
        diagnose('aliyun_cloud_phone_stream_connect_failed', {
          ...diagnosticContext,
          instanceId,
          branch: 'sdk',
          stage,
          elapsedMs: Date.now() - start,
          ticketMs,
          browserMs,
          browserLaunchMs,
          contextMs,
          assetMs,
          navigationMs,
          pendingHostCount,
          pageErrorCount,
          requestFailedCount,
          ...transportSignals,
          assetAbsoluteTargetCount: asset?.stats.absoluteTargetCount || 0,
          assetNotFoundCount: asset?.stats.notFoundCount || 0,
          assetRoutedMainCount: asset?.stats.routedMainCount || 0,
          assetRoutedContainerCount: asset?.stats.routedContainerCount || 0,
          ...(readiness ? { sdkConnected: readiness.connected, sdkChannelReady: readiness.channelReady,
            sdkFilePanelReady: readiness.filePanelReady, sdkErrorSeen: readiness.errorSeen,
            sdkDisconnected: readiness.disconnected,
            sdkStarted: readiness.started, sdkIframePresent: readiness.iframePresent,
            sdkIframeRepaired: readiness.iframeRepaired,
            sdkIframeSrcSet: readiness.iframeSrcSet,
            sdkIframeSrcLocalContainer: readiness.iframeSrcLocalContainer } : {}),
        }, error);
        const timeout = /timeout/i.test(message);
        // Only fixed codes or single JS identifiers may escape the private page.
        const known = /ALIYUN_CLOUD_PHONE_SDK_(GLOBAL_MISSING|DISCONNECTED|IFRAME_DOCUMENT_MISSING|IFRAME_NOT_NAVIGATED)/.exec(message);
        const reference =
          /(?:ReferenceError: )?([a-zA-Z_$][a-zA-Z0-9_$]*) is not defined/.exec(
            message
          );
        const property =
          /Cannot read properties of (?:undefined|null) \(reading ['"]([a-zA-Z_$][a-zA-Z0-9_$]*)['"]\)/.exec(
            message
          );
        const detail = known
          ? '_' + known[1]
          : reference
          ? '_REFERENCE_' + reference[1]
          : property
          ? '_PROPERTY_' + property[1]
          : timeout
          ? '_TIMEOUT'
          : '';
        throw Object.assign(new Error('ALIYUN_CLOUD_PHONE_STREAM_CONNECT_FAILED:' + stage + detail), {
          streamBranch: 'sdk', streamStage: stage, streamReadiness: readiness,
          streamSignals: { pendingHostCount, pageErrorCount, requestFailedCount,
            ...transportSignals,
            assetAbsoluteTargetCount: asset?.stats.absoluteTargetCount || 0,
            assetNotFoundCount: asset?.stats.notFoundCount || 0,
            assetRoutedMainCount: asset?.stats.routedMainCount || 0,
            assetRoutedContainerCount: asset?.stats.routedContainerCount || 0 },
          cause: error,
        });
      }
    }

    /** Each command is sent exactly once; unknown results poison this lease's stream. */
    execute(command: string, timeoutMs = 15000): Promise<string> {
      const execute = async () => {
        if (this.failure) throw this.failure;
        if (this.closed) throw new Error('ALIYUN_CLOUD_PHONE_STREAM_UNAVAILABLE');
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
          throw new Error('INVALID_ALIYUN_CLOUD_PHONE_COMMAND_TIMEOUT');
        this.lastRequestId = Math.max(Date.now(), this.lastRequestId + 1);
        const id = String(this.lastRequestId),
          started = Date.now();
        let reason: EcpStreamFailureReason = 'TRANSPORT_FAILED';
        try {
          const raw = await this.page.evaluate(
            ({ id, command, timeoutMs }) =>
              new Promise<string>((resolve, reject) => {
                if ((window as any).__ecpDisconnected)
                  return reject(new Error('ALIYUN_CLOUD_PHONE_STREAM_COMMAND_DISCONNECTED'));
                const session = (window as any).__ecp;
                const replies = (window as EcpReplyWindow).__ecpReplies;
                if (!replies)
                  return reject(new Error('ALIYUN_CLOUD_PHONE_STREAM_COMMAND_REPLY_ROUTER_UNAVAILABLE'));
                const timer = setTimeout(() => {
                  replies.delete(id);
                  reject(new Error('ALIYUN_CLOUD_PHONE_STREAM_COMMAND_TIMEOUT'));
                }, timeoutMs);
                replies.set(id, { resolve, reject, timer });
                try {
                  session.sendLyncMessage(
                    'lync_adb_shell',
                    JSON.stringify({
                      id,
                      cmd: 'unset LD_LIBRARY_PATH LD_PRELOAD; ' + command,
                    })
                  );
                } catch {
                  clearTimeout(timer);
                  replies.delete(id);
                  reject(new Error('ALIYUN_CLOUD_PHONE_STREAM_COMMAND_SEND_FAILED'));
                }
              }),
            { id, command, timeoutMs }
          );
          reason = 'REPLY_INVALID';
          const reply = parseEcpStreamReply(raw);
          if (reply.id !== id)
            throw new Error('invalid reply');
          if (Buffer.byteLength(reply.output) >= 4000) {
            reason = 'OUTPUT_LIMIT';
            throw new Error('reply output limit');
          }
          this.metrics.commands++;
          this.metrics.commandMs += Date.now() - started;
          return reply.output;
        } catch (error) {
          if (reason === 'TRANSPORT_FAILED' && error instanceof Error) {
            const known = /ALIYUN_CLOUD_PHONE_(?:STREAM_COMMAND_(TIMEOUT|DISCONNECTED|REPLY_ROUTER_UNAVAILABLE|SEND_FAILED)|SDK_(DISCONNECTED))/.exec(error.message);
            if (known) reason = (known[1] || known[2]) as EcpStreamFailureReason;
          }
          this.failure = new EcpStreamCommandError(reason, error);
          console.warn('[aliyunCloudPhone stream command failure]', JSON.stringify({
            instanceId: this.instanceId, requestId: id, reason,
            timeoutMs, elapsedMs: Date.now() - started,
          }));
          throw this.failure;
        }
      };
      const result = this.queue.then(execute);
      this.queue = result.then(
        () => undefined,
        () => undefined
      );
      return result;
    }

    async capture(): Promise<Buffer> {
      if (this.failure) throw this.failure;
      if (this.closed) throw new Error('ALIYUN_CLOUD_PHONE_STREAM_UNAVAILABLE');
      const start = Date.now();
      try {
        const encoded = await this.page.evaluate(
          () =>
            new Promise<string>((resolve, reject) => {
              const timer = setTimeout(
                () => reject(new Error('capture timeout')),
                8000
              );
              (window as any).__ecp.getScreenshot((blob: Blob) => {
                if (!blob?.size || blob.size > 10 * 1024 * 1024) {
                  clearTimeout(timer);
                  reject(new Error('invalid screenshot'));
                  return;
                }
                const reader = new FileReader();
                reader.onerror = () => {
                  clearTimeout(timer);
                  reject(new Error('read failed'));
                };
                reader.onload = () => {
                  clearTimeout(timer);
                  resolve(String(reader.result).split(',')[1]);
                };
                reader.readAsDataURL(blob);
              }, false);
            })
        );
        const data = Buffer.from(encoded, 'base64');
        if (data.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a')
          throw new Error('not PNG');
        this.metrics.captures++;
        this.metrics.captureMs += Date.now() - start;
        return data;
      } catch {
        throw new Error('ALIYUN_CLOUD_PHONE_STREAM_CAPTURE_FAILED');
      }
    }

    async close() {
      if (this.closed) return;
      this.closed = true;
      try {
        await stopSdkSession(this.page).catch(error => {
          diagnose('aliyun_cloud_phone_stream_sdk_stop_failed', {
            instanceId: this.instanceId, stage: 'CLOSE',
          }, error);
        });
        await closeContext(this.context);
      } finally {
        this.server.close();
        releaseBrowser();
      }
    }
  }
  return { connect: EcpStreamSession.connect };
}
