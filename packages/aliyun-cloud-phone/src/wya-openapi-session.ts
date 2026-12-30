import { randomUUID } from 'node:crypto';
import { URL } from 'node:url';
import Client, {
  CreateScreenshotRequest,
  DescribeInvocationsRequest,
  DescribeTasksRequest,
  RunSyncCommandRequest,
} from '@alicloud/eds-aic20230930';
import type { WyaPhoneHandle } from './wya-phone-provider';

type Pause = (ms: number) => Promise<void>;

function shellArg(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function safeCode(error: unknown): string {
  if (!error || typeof error !== 'object' || !('code' in error)) return 'TransportError';
  const code = String(error.code);
  return /^[A-Za-z][A-Za-z0-9_.-]{0,80}$/.test(code) ? code : 'TransportError';
}

async function downloadPng(urlValue: string): Promise<Buffer> {
  let url: URL;
  try {
    url = new URL(urlValue);
  } catch {
    throw new Error('WYA_SCREENSHOT_URL_INVALID');
  }
  if (url.protocol !== 'https:' || !/\.aliyuncs\.com$/i.test(url.hostname))
    throw new Error('WYA_SCREENSHOT_URL_UNTRUSTED');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(url, { redirect: 'error', signal: controller.signal });
    if (!response.ok || !response.body) throw new Error('WYA_SCREENSHOT_DOWNLOAD_FAILED');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.length;
      if (size > 10 * 1024 * 1024) throw new Error('WYA_SCREENSHOT_TOO_LARGE');
      chunks.push(item.value);
    }
    const data = Buffer.concat(chunks);
    if (!data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
      throw new Error('WYA_SCREENSHOT_NOT_PNG');
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/** Minimal WYA OpenAPI handle. It controls an existing instance and never creates or deletes one. */
export async function createWyaOpenApiHandle(
  client: Client,
  instanceId: string,
  options: { pause?: Pause; now?: () => number; unicodeInput?: boolean } = {}
): Promise<WyaPhoneHandle> {
  const pause = options.pause ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;

  const waitInvocation = async (invocationId: string, timeoutMs: number) => {
    const deadline = now() + timeoutMs;
    while (now() < deadline) {
      const body = (await client.describeInvocations(new DescribeInvocationsRequest({
        instanceIds: [instanceId], invocationId,
      }))).body;
      const item = body?.data?.find(entry => entry.instanceId === instanceId && entry.invocationId === invocationId);
      const status = String(item?.invocationStatus || '').toLowerCase();
      if (status === 'success') return String(item?.output || '');
      if (item && !['running', 'pending'].includes(status))
        throw new Error(`WYA_COMMAND_FAILED:${status || 'unknown'}`);
      await pause(500);
    }
    throw new Error('WYA_COMMAND_OUTCOME_UNKNOWN');
  };

  const executeCommand = async (command: string, timeoutMs = 15_000) => {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 60_000)
      throw new Error('WYA_COMMAND_TIMEOUT_INVALID');
    const wrapped = `sh -c ${shellArg(command)} 2>&1; _wya_rc=$?; printf '\\n__WYA_EXIT_CODE__:%s' "$_wya_rc"`;
    let body;
    try {
      body = (await client.runSyncCommand(new RunSyncCommandRequest({
        instanceIds: [instanceId], commandContent: wrapped,
        waitTime: 500, contentEncoding: 'PlainText',
      }))).body;
    } catch (error) {
      throw new Error(`WYA_RUN_COMMAND_REQUEST_FAILED:${safeCode(error)}`);
    }
    const item = body?.data?.find(entry => entry.instanceId === instanceId);
    const status = String(item?.invocationStatus || '').toLowerCase();
    const output = status === 'success'
      ? String(item?.output || '')
      : ['running', 'pending'].includes(status) && item?.invocationId
        ? await waitInvocation(item.invocationId, timeoutMs)
        : (() => { throw new Error(`WYA_COMMAND_FAILED:${status || 'missing-result'}`); })();
    const match = /\n__WYA_EXIT_CODE__:(\d+)\s*$/.exec(output);
    if (!match) throw new Error('WYA_COMMAND_OUTCOME_UNKNOWN');
    const exitCode = Number(match[1]);
    const stdout = output.slice(0, match.index);
    return { success: exitCode === 0, output: stdout, exitCode,
      ...(exitCode === 0 ? {} : { errorMessage: `exit ${exitCode}` }) };
  };

  const sizeResult = await executeCommand('wm size');
  const sizes = [...sizeResult.output.matchAll(/(?:Physical|Override) size:\s*(\d+)x(\d+)/g)];
  const size = sizes.at(-1);
  if (!size || Number(size[1]) < 1 || Number(size[2]) < 1)
    throw new Error('WYA_SCREEN_SIZE_UNAVAILABLE');

  const screenshot = async () => {
    let taskId: string | undefined;
    try {
      const body = (await client.createScreenshot(new CreateScreenshotRequest({
        androidInstanceIdList: [instanceId], screenshotId: `koko_${randomUUID()}`,
      }))).body;
      taskId = body?.tasks?.find(task => task.androidInstanceId === instanceId)?.taskId;
    } catch (error) {
      throw new Error(`WYA_SCREENSHOT_REQUEST_FAILED:${safeCode(error)}`);
    }
    if (!taskId) throw new Error('WYA_SCREENSHOT_TASK_MISSING');
    const deadline = now() + 60_000;
    while (now() < deadline) {
      const body = (await client.describeTasks(new DescribeTasksRequest({ taskIds: [taskId] }))).body;
      const task = body?.data?.find(item => item.taskId === taskId && (!item.instanceId || item.instanceId === instanceId));
      if (task?.taskStatus === 'Finished') return { success: true, data: await downloadPng(String(task.result || '')) };
      if (task && ['Failed', 'Skipped', 'PartFinished'].includes(String(task.taskStatus)))
        throw new Error(`WYA_SCREENSHOT_FAILED:${task.errorCode || task.taskStatus}`);
      await pause(500);
    }
    throw new Error('WYA_SCREENSHOT_OUTCOME_UNKNOWN');
  };

  const commandAction = async (command: string) => executeCommand(command);
  const inputText = async (text: string) => {
    if (/[^\x20-\x7e]/.test(text)) {
      if (!options.unicodeInput) throw new Error('WYA_UNICODE_INPUT_UNSUPPORTED');
      const ime = await executeCommand('settings get secure default_input_method');
      if (ime.output.trim() !== 'com.android.adbkeyboard/.AdbIME')
        throw new Error('WYA_ADB_KEYBOARD_REQUIRED');
      return commandAction(`am broadcast -a ADB_INPUT_B64 --es msg ${shellArg(Buffer.from(text).toString('base64'))}`);
    }
    return commandAction(`input text ${shellArg(text.replace(/ /g, '%s'))}`);
  };
  return {
    deviceSize: { width: Number(size[1]), height: Number(size[2]) },
    screenshotFormat: 'png',
    command: { executeCommand },
    mobile: {
      betaTakeScreenshot: screenshot,
      tap: (x, y) => commandAction(`input tap ${Math.round(x)} ${Math.round(y)}`),
      swipe: (x, y, endX, endY, durationMs = 300) => commandAction(
        `input swipe ${Math.round(x)} ${Math.round(y)} ${Math.round(endX)} ${Math.round(endY)} ${Math.round(durationMs)}`
      ),
      inputText,
      replaceText: async text => {
        const cleared = await commandAction('input keycombination 113 123 && input keyevent 67');
        if (!cleared.success) return cleared;
        return inputText(text);
      },
      sendKey: key => {
        if (!/^\d{1,3}$/.test(String(key))) throw new Error('WYA_KEY_CODE_INVALID');
        return commandAction(`input keyevent ${Number(key)}`);
      },
    },
  };
}
