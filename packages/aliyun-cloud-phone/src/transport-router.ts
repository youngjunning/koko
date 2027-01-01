import {
  ALIYUN_CLOUD_PHONE_UI_DUMP_COMMAND,
  type EcpInvoke,
} from './ecp-session';
import { quoteShellArg } from './shell';
import type { WyaStreamSession } from './ecp-stream';

const OPEN_API_COMMANDS = [
  'pm list packages',
  ALIYUN_CLOUD_PHONE_UI_DUMP_COMMAND,
  'uiautomator dump',
  'dumpsys input_method',
  'dumpsys activity activities',
  'pidof',
  'logcat',
].map(command => `sh -c ${quoteShellArg(command).slice(0, -1)}`);

export function createWyaTransportRouter(options: {
  instanceId: string;
  openApi: EcpInvoke;
  connectStream(): Promise<WyaStreamSession>;
  assertActive(): Promise<void>;
  onConnectFailure(error: unknown, elapsedMs: number): Record<string, unknown>;
}) {
  let stream: Promise<WyaStreamSession | undefined> | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;
  let fallback: { mode: 'openapi'; streamFallback: true; streamFailure: Record<string, unknown> } | undefined;

  async function connectWithFallback() {
    const started = Date.now();
    try {
      return await options.connectStream();
    } catch (error) {
      if (closed) return undefined;
      let streamFailure: Record<string, unknown> = {};
      try {
        streamFailure = options.onConnectFailure(error, Date.now() - started);
      } catch {
        // Diagnostics cannot block fallback before a device action has been dispatched.
      }
      fallback = { mode: 'openapi', streamFallback: true, streamFailure };
      return undefined;
    }
  }

  async function getStream() {
    if (stream) return stream;
    await options.assertActive();
    assertOpen();
    if (stream) return stream;
    // Publish the pending connection before the host callback can close the router.
    let resolveConnection!: (connection: Promise<WyaStreamSession | undefined>) => void;
    stream = new Promise(resolve => { resolveConnection = resolve; });
    resolveConnection(connectWithFallback());
    return stream;
  }

  function assertOpen() {
    if (closed) throw new Error('ALIYUN_CLOUD_PHONE_TRANSPORT_CLOSED');
  }

  async function invoke(
    action: Parameters<EcpInvoke>[0],
    params: Parameters<EcpInvoke>[1],
    timeoutMs?: number,
    transport?: 'command-api',
    onAuthorized?: () => void,
  ): ReturnType<EcpInvoke> {
    assertOpen();
    await options.assertActive();
    assertOpen();
    onAuthorized?.();
    const openApi = () => options.openApi(action, params, timeoutMs, transport);
    if (action !== 'RunSyncCommand' || transport === 'command-api') return openApi();
    const command = String(params.commandContent);
    if (OPEN_API_COMMANDS.some(prefix => command.startsWith(prefix) && /[\s']/.test(command[prefix.length] || '')))
      return openApi();

    const connection = await getStream();
    assertOpen();
    await options.assertActive();
    assertOpen();
    if (!connection) return openApi();
    // Dispatch failures can leave the device action in progress. Never replay it.
    const output = await connection.execute(command, timeoutMs);
    return { data: [{ instanceId: options.instanceId, invocationStatus: 'Success', output }] };
  }

  return {
    invoke,
    async capture() {
      assertOpen();
      await options.assertActive();
      assertOpen();
      const connection = await getStream();
      assertOpen();
      await options.assertActive();
      assertOpen();
      if (!connection) return undefined;
      const image = await connection.capture();
      assertOpen();
      await options.assertActive();
      assertOpen();
      return image;
    },
    metrics: () => fallback ?? stream?.then(connection => connection && ({ ...connection.metrics })),
    close() {
      closed = true;
      return closing ??= (async () => {
        await (await stream)?.close();
      })();
    },
  };
}
