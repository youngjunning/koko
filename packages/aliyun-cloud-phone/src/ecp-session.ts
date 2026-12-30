import { randomUUID } from 'node:crypto';
import { URL } from 'url';
import { gunzipSync } from 'node:zlib';
import { quoteShellArg } from './shell';

// Reuse the resident helper instead of registering a competing UiAutomation client.
// Animated screens must not keep the helper waiting for its default 10-second idle window.
export const ALIYUN_CLOUD_PHONE_UI_DUMP_COMMAND =
  'set -o pipefail; wya dump ui -xml -timeout=200 -globalTimeout=1500 | gzip -c | base64';
export const ALIYUN_CLOUD_PHONE_NATIVE_UI_DUMP_COMMAND =
  'uiautomator dump /sdcard/wya-window.xml >/dev/null && cat /sdcard/wya-window.xml';
const CLEAR_FOCUSED_TEXT_COMMAND =
  'input keycombination 113 123 && input keycombination 113 59 122 && input keyevent 67';
const RECENT_INPUT_TARGET_MS = 5000;

export type EcpAction =
  | 'RunSyncCommand'
  | 'RunCommand'
  | 'CreateScreenshot'
  | 'DescribeTasks'
  | 'DescribeInvocations'
  | 'SendFile'
  | 'FetchFile';
export interface EcpEntry {
  instanceId?: string;
  androidInstanceId?: string;
  invocationStatus?: string;
  invocationId?: string;
  output?: string;
  taskId?: string;
  taskStatus?: string;
  result?: string;
  errorMsg?: string;
  errorCode?: string;
}
export interface EcpResponse {
  data?: EcpEntry[];
  tasks?: EcpEntry[];
}
export type EcpInvoke = (
  action: EcpAction,
  params: Record<string, unknown>,
  timeoutMs?: number,
  transport?: 'command-api'
) => Promise<EcpResponse>;

export class EcpCommandExitError extends Error {
  constructor(readonly exitCode: number, readonly operation: string) {
    super(`云手机命令失败，退出码 ${exitCode}（${operation}）`);
  }
}

export interface EcpSessionOptions {
  namespace?: string;
  hierarchyFilePrefix?: string;
  canReadRecording?: (path: string) => boolean;
  download: (url: string) => Promise<Buffer>;
  upload: (localPath: string) => Promise<string>;
  pause?: (ms: number) => Promise<void>;
  now?: () => number;
  unicodeInput?: boolean;
  provisionAdbKeyboard?: (session: EcpCloudPhoneSession) => Promise<void>;
  readRecording?: (path: string) => Promise<Buffer>;
  recoverUIAutomation?: (timeoutMs: number) => Promise<void>;
  /** Undefined means Stream never connected; use the OpenAPI screenshot path. */
  capture?: () => Promise<Buffer | undefined>;
  transportMetrics?: () => unknown;
}

/** 普通无影云手机的设备句柄；只适配现有执行器用到的原语，不创建或删除实例。 */
export class EcpCloudPhoneSession {
  readonly provider = 'aliyunCloudPhone';
  readonly screenshotFormat = 'png' as const;
  readonly deviceSize = { width: 720, height: 1280 };
  private readonly pause: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly namespace: string;
  private readonly hierarchyFilePrefix: string;
  private nativeUIRecoveryAttempted = false;
  private lastTap?: { x: number; y: number; at: number };

  constructor(
    readonly sessionId: string,
    private readonly invoke: EcpInvoke,
    private readonly options: EcpSessionOptions
  ) {
    this.pause =
      options.pause || (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.now = options.now || Date.now;
    this.namespace = options.namespace ?? 'wya';
    this.hierarchyFilePrefix = options.hierarchyFilePrefix ?? 'wya-window';
    if (!/^[a-z][a-z0-9_]*$/i.test(this.namespace) || !/^[a-z][a-z0-9_-]*$/i.test(this.hierarchyFilePrefix))
      throw new Error('Invalid cloud phone session naming options.');
  }

  get transportMetrics() {
    return this.options.transportMetrics?.();
  }

  private usesManagedKeyboard() {
    return (
      this.options.unicodeInput === true && !!this.options.provisionAdbKeyboard
    );
  }

  private async commitText(text: string, replace = false) {
    if (!this.options.unicodeInput)
      throw new Error(
        'Unicode 输入未启用，请设置 aliyunCloudPhone.unicodeInputEnabled=true'
      );

    const recentTap = this.lastTap;
    const tapAge = recentTap ? this.now() - recentTap.at : -1;
    const inputTarget =
      recentTap && tapAge >= 0 && tapAge <= RECENT_INPUT_TARGET_MS
        ? { x: recentTap.x, y: recentTap.y }
        : undefined;

    const adbIme = 'com.android.adbkeyboard/.AdbIME';
    const ime = await this.command.executeCommand(
      'settings get secure default_input_method; settings get secure enabled_input_methods'
    );
    const [previousIme, enabled = ''] = ime.output.trim().split(/\r?\n/);
    if (!/^[\w.]+\/[\w.$]+$/.test(previousIme))
      throw new Error('无法读取云手机原输入法，不能安全切换 ADBKeyboard');

    const switchIme = previousIme !== adbIme;
    if (switchIme && !this.options.provisionAdbKeyboard)
      throw new Error('Unicode 输入要求当前输入法为 ADBKeyboard');
    const enableIme =
      switchIme &&
      !enabled.split(':').some(item => item.split(';')[0] === adbIme);
    let installed = false;
    let enabling = false;
    let switching = false;
    try {
      if (enableIme) {
        const pkg = await this.command.executeCommand(
          'pm list packages com.android.adbkeyboard'
        );
        if (!/^package:com\.android\.adbkeyboard\s*$/m.test(pkg.output)) {
          if (!this.options.provisionAdbKeyboard)
            throw new Error('云手机未安装 ADBKeyboard');
          await this.options.provisionAdbKeyboard(this);
          installed = true;
        }
        enabling = true;
        await this.command.executeCommand(
          `ime enable ${quoteShellArg(adbIme)}`
        );
      }
      if (switchIme) {
        switching = true;
        await this.command.executeCommand(`ime set ${quoteShellArg(adbIme)}`);
        const selected = await this.command.executeCommand(
          'settings get secure default_input_method'
        );
        if (selected.output.trim() !== adbIme)
          throw new Error('云手机未能切换到 ADBKeyboard');
        await this.pause(350);
      }
      if (replace)
        await this.command.executeCommand(CLEAR_FOCUSED_TEXT_COMMAND);
      if (inputTarget) {
        await this.command.executeCommand(
          `input tap ${inputTarget.x} ${inputTarget.y}`
        );
        await this.pause(300);
      }
      const result = await this.command.executeCommand(
        `am broadcast --receiver-foreground -a ADB_INPUT_B64 -p com.android.adbkeyboard --es msg ${quoteShellArg(
          Buffer.from(text).toString('base64')
        )}`
      );
      // Upstream ADBKeyboard commits the text without setting an ordered broadcast result.
      if (!/Broadcast completed: result=(?:0|-1)\b/.test(result.output))
        throw new Error('Unicode 输入广播未完成');
      // The broadcast receiver posts commitText through the IME. Restoring the
      // previous keyboard immediately can detach the input connection before a
      // WebView consumes that commit even though the broadcast already returned.
      await this.pause(350);
      return result;
    } finally {
      try {
        if (switching)
          await this.command.executeCommand(
            `ime set ${quoteShellArg(previousIme)}`
          );
      } finally {
        if (installed)
          await this.command.executeCommand(
            'pm uninstall com.android.adbkeyboard'
          );
        else if (enabling)
          await this.command.executeCommand(
            `ime disable ${quoteShellArg(adbIme)}`
          );
      }
    }
  }

  async initialize(): Promise<this> {
    const result = await this.command.executeCommand('wm size');
    const matches = [
      ...result.output.matchAll(/(?:Physical|Override) size:\s*(\d+)x(\d+)/g),
    ];
    const size = matches[matches.length - 1];
    if (!size || Number(size[1]) <= 0 || Number(size[2]) <= 0)
      throw new Error('无法读取云手机屏幕尺寸');
    this.deviceSize.width = Number(size[1]);
    this.deviceSize.height = Number(size[2]);
    return this;
  }

  private async waitTask(taskId: string, timeoutMs = 60000): Promise<EcpEntry> {
    const deadline = this.now() + timeoutMs;
    // 次数上限同时约束替身时钟、平台异常及无进展请求。
    for (let attempt = 0; attempt < Math.ceil(timeoutMs / 500); attempt++) {
      if (this.now() >= deadline) break;
      const response = await this.invoke('DescribeTasks', {
        taskIds: [taskId],
      });
      const task = response.data?.find(
        item =>
          item.taskId === taskId &&
          (!item.instanceId || item.instanceId === this.sessionId)
      );
      if (task?.taskStatus === 'Finished') return task;
      if (task?.taskStatus && ['Failed', 'Skipped', 'PartFinished'].includes(task.taskStatus)) {
        throw new Error(
          `云手机任务 ${taskId} ${task.taskStatus}: ${
            task.errorMsg || task.errorCode || '未完成'
          }`
        );
      }
      await this.pause(500);
    }
    throw new Error(`云手机任务 ${taskId} 超时，状态未知；未自动重发操作`);
  }

  // 实机 RunSyncCommand 的 invocationId 在 DescribeTasks 中查不到；命令按
  // DescribeInvocations 查询，截图/传文件仍使用各自的 DescribeTasks taskId。
  private async waitInvocation(
    invocationId: string,
    timeoutMs: number
  ): Promise<EcpEntry> {
    const deadline = this.now() + timeoutMs;
    for (let attempt = 0; attempt < Math.ceil(timeoutMs / 500); attempt++) {
      if (this.now() >= deadline) break;
      const response = await this.invoke('DescribeInvocations', {
        instanceIds: [this.sessionId],
        invocationId,
      });
      const item = response.data?.find(
        entry =>
          entry.instanceId === this.sessionId &&
          entry.invocationId === invocationId
      );
      const status = String(item?.invocationStatus).toLowerCase();
      if (item && status === 'success') return item;
      if (item && !['running', 'pending'].includes(status))
        throw new Error(
          `云手机命令 ${invocationId} ${item.invocationStatus}；未自动重发操作`
        );
      await this.pause(500);
    }
    throw new Error(
      `云手机命令 ${invocationId} 超时，状态未知；未自动重发操作`
    );
  }

  readonly command = {
    executeCommand: async (
      commandContent: string,
      timeoutMs = 15000,
      transport?: 'command-api'
    ): Promise<{
      success: boolean;
      output: string;
      exitCode: number;
      errorMessage?: string;
    }> => {
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
        throw new Error('INVALID_ALIYUN_CLOUD_PHONE_COMMAND_TIMEOUT');
      const exitMarker = `__${this.namespace.toUpperCase()}_EXIT_CODE__`;
      const wrapped = `sh -c ${quoteShellArg(
        commandContent
      )} 2>&1; _${this.namespace}_rc=$?; printf '\\n${exitMarker}:%s' "$_${this.namespace}_rc"`;
      const parseOutput = (output: string) => {
        const match = new RegExp(`\\n${exitMarker}:(\\d+)\\s*$`).exec(output);
        if (!match)
          throw new Error('云手机命令未返回 shell 退出码，执行结果未知');
        const exitCode = Number(match[1]);
        if (exitCode !== 0) {
          const operation =
            commandContent === ALIYUN_CLOUD_PHONE_UI_DUMP_COMMAND ||
            commandContent.startsWith('uiautomator dump ')
              ? 'dump-ui-hierarchy'
              : commandContent.startsWith('monkey -p ')
              ? 'launch-app'
              : commandContent.startsWith('pm clear ')
              ? 'clear-app-data'
              : commandContent.startsWith('am force-stop ')
              ? 'stop-app'
              : 'shell';
          throw new EcpCommandExitError(exitCode, operation);
        }
        return {
          success: true,
          output: output.slice(0, match.index),
          exitCode,
        };
      };
      const response = await this.invoke(
        'RunSyncCommand',
        {
          instanceIds: [this.sessionId],
          commandContent: wrapped,
          waitTime: 500,
          contentEncoding: 'PlainText',
        },
        timeoutMs,
        transport
      );
      const item = response.data?.find(
        entry => entry.instanceId === this.sessionId
      );
      if (item && String(item.invocationStatus).toLowerCase() === 'success')
        return parseOutput(String(item.output || ''));
      if (
        item?.invocationId &&
        ['running', 'pending'].includes(
          String(item.invocationStatus).toLowerCase()
        )
      ) {
        const invocation = await this.waitInvocation(
          item.invocationId,
          timeoutMs
        );
        return parseOutput(String(invocation.output || ''));
      }
      throw new Error(
        `云手机命令未成功: ${item?.invocationStatus || '缺少目标实例结果'}`
      );
    },
  };

  async readUiHierarchy(): Promise<string> {
    const path = `/sdcard/${this.hierarchyFilePrefix}-${randomUUID()}.xml`;
    const execute = this.command.executeCommand;
    const chunkSize = 2500;
    try {
      const result = await execute(
        `uiautomator dump --compressed ${path} >/dev/null && wc -c < ${path}`,
        10000
      );
      const size = Number(result.output.trim());
      if (!Number.isInteger(size) || size <= 0 || size > 512000) {
        throw new Error('云手机无障碍树长度无效');
      }
      const chunks: Buffer[] = [];
      for (let offset = 0; offset < size; offset += chunkSize) {
        const chunk = await execute(
          `dd if=${path} bs=${chunkSize} skip=${
            offset / chunkSize
          } count=1 2>/dev/null | base64`,
          10000
        );
        const bytes = Buffer.from(chunk.output.trim(), 'base64');
        if (bytes.length !== Math.min(chunkSize, size - offset)) {
          throw new Error('云手机无障碍树读取不完整');
        }
        chunks.push(bytes);
      }
      return Buffer.concat(chunks).toString('utf8');
    } finally {
      await execute(`rm -f ${path}`, 10000).catch(() => undefined);
    }
  }

  private coordinate(value: number, limit: number): number {
    if (!Number.isFinite(value) || value < 0 || value >= limit)
      throw new Error('云手机动作坐标超出屏幕');
    return Math.round(value);
  }

  private async readNativeUI(timeoutMs: number) {
    const result = await this.command
      .executeCommand(
        ALIYUN_CLOUD_PHONE_UI_DUMP_COMMAND,
        Math.min(timeoutMs, 60000)
      )
      .catch(error => {
        if (error instanceof EcpCommandExitError && error.exitCode === 137)
          throw new Error('NATIVE_UI_DUMP_TERMINATED');
        throw error;
      });
    // ECP command output can silently omit the middle of a large response.
    // Gzip keeps XML small and its checksum rejects any transport corruption.
    const encoded = result.output.replace(/\s/g, '');
    let raw: string;
    try {
      if (
        encoded.length > 700000 ||
        encoded.length % 4 !== 0 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)
      )
        throw new Error('Invalid encoding');
      raw = gunzipSync(Buffer.from(encoded, 'base64'), {
        maxOutputLength: 500000,
      })
        .toString('utf8')
        .trim();
    } catch {
      throw new Error('INVALID_UI_TREE_TRANSPORT');
    }
    // The resident ECP helper owns UiAutomation; its failure envelope still exits 0.
    if (/<!--\s*Error: Failed to connect UiAutomation\s*-->/.test(raw))
      throw new Error('NATIVE_UI_AUTOMATION_UNAVAILABLE');
    // ECP returns only the declaration while an app has no accessible root yet.
    // Let the caller's bounded startup-observation loop reread; partial trees still fail.
    if (/^<\?xml\s[^?]*\?>$/.test(raw)) return { success: true, raw: '' };
    if (
      raw.length > 500000 ||
      /<!DOCTYPE|<!ENTITY/i.test(raw) ||
      !/^(?:<\?xml[^?]*\?>\s*)?<hierarchy\b/.test(raw) ||
      !/<\/hierarchy>\s*$/.test(raw)
    )
      throw new Error('INVALID_UI_TREE');
    return { success: true, raw };
  }

  readonly mobile = {
    getAllUIElements: async (timeoutMs = 3000, format: 'xml' = 'xml') => {
      if (format !== 'xml' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)
        throw new Error('INVALID_UI_REQUEST');
      const deadline = this.now() + timeoutMs;
      try {
        return await this.readNativeUI(timeoutMs);
      } catch (error) {
        if (
          !(error instanceof Error) ||
          error.message !== 'NATIVE_UI_AUTOMATION_UNAVAILABLE' ||
          !this.options.recoverUIAutomation
        )
          throw error;
        if (this.nativeUIRecoveryAttempted)
          throw new Error('NATIVE_UI_RECOVERY_FAILED');
        this.nativeUIRecoveryAttempted = true;
        try {
          const remaining = () => {
            const ms = deadline - this.now();
            if (ms <= 0) throw new Error('UI_OBSERVE_TIMEOUT');
            return ms;
          };
          await this.options.recoverUIAutomation(remaining());
          return await this.readNativeUI(remaining());
        } catch {
          throw new Error('NATIVE_UI_RECOVERY_FAILED');
        }
      }
    },
    betaTakeScreenshot: async () => {
      if (this.options.capture) {
        const data = await this.options.capture();
        if (data) return { success: true, data };
      }
      const response = await this.invoke('CreateScreenshot', {
        androidInstanceIdList: [this.sessionId],
        screenshotId: `${this.namespace}_${randomUUID()}`,
      });
      const taskId = response.tasks?.find(
        item => item.androidInstanceId === this.sessionId
      )?.taskId;
      if (!taskId) throw new Error('截图接口未返回目标实例任务');
      const task = await this.waitTask(taskId);
      // 实测 Result 是带签名的 URL 字符串，不是 JSON 对象。
      let url: URL;
      try {
        url = new URL(task.result ?? '');
      } catch {
        throw new Error('截图地址无效');
      }
      if (
        url.protocol !== 'https:' ||
        !/^cloudphone-saved-bucket-[a-z0-9-]+\.oss-[a-z0-9-]+\.aliyuncs\.com$/.test(
          url.hostname
        )
      )
        throw new Error('截图地址不是受支持的 OSS HTTPS 地址');
      return { success: true, data: await this.options.download(url.href) };
    },
    tap: async (x: number, y: number) => {
      const target = {
        x: this.coordinate(x, this.deviceSize.width),
        y: this.coordinate(y, this.deviceSize.height),
      };
      const result = await this.command.executeCommand(
        `input tap ${target.x} ${target.y}`
      );
      this.lastTap = { ...target, at: this.now() };
      return result;
    },
    swipe: async (
      x: number,
      y: number,
      endX: number,
      endY: number,
      durationMs = 300
    ) => {
      if (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > 10000)
        throw new Error('滑动时长无效');
      const result = await this.command.executeCommand(
        `input swipe ${this.coordinate(
          x,
          this.deviceSize.width
        )} ${this.coordinate(y, this.deviceSize.height)} ${this.coordinate(
          endX,
          this.deviceSize.width
        )} ${this.coordinate(endY, this.deviceSize.height)} ${Math.round(
          durationMs
        )}`
      );
      this.lastTap = undefined;
      return result;
    },
    sendKey: async (key: number | string) => {
      if (!/^\d{1,3}$/.test(String(key)))
        throw new Error('云手机仅接受 Android 数值键码');
      const result = await this.command.executeCommand(
        `input keyevent ${Number(key)}`
      );
      this.lastTap = undefined;
      return result;
    },
    inputText: async (text: string) => {
      if ((text && this.usesManagedKeyboard()) || /[^\x20-\x7E]/.test(text))
        return this.commitText(text);
      if (text.includes('%s'))
        throw new Error(
          'Android input text 无法无损输入字面量 %s，请使用 Unicode 输入法'
        );
      return this.command.executeCommand(
        `input text ${quoteShellArg(text.replace(/ /g, '%s'))}`
      );
    },
    replaceText: async (text: string) => {
      if (this.usesManagedKeyboard()) {
        return text
          ? this.commitText(text, true)
          : this.command.executeCommand(CLEAR_FOCUSED_TEXT_COMMAND);
      }
      if (/[^\x20-\x7E]/.test(text) || text.includes('%s'))
        throw new Error('批量输入仅接受可无损输入的 ASCII 文本');
      return this.command.executeCommand(
        `${CLEAR_FOCUSED_TEXT_COMMAND} && input text ${quoteShellArg(
          text.replace(/ /g, '%s')
        )}`
      );
    },
    getInstalledApps: async () => {
      const result = await this.command.executeCommand('pm list packages');
      return {
        success: true,
        data: result.output
          .split(/\r?\n/)
          .filter(line => line.startsWith('package:'))
          .map(line => ({ packageName: line.slice(8).trim() })),
      };
    },
  };

  readonly fileSystem = {
    readFile: async (path: string, options: { format: 'bytes' }) => {
      if (
        options?.format !== 'bytes' ||
        !this.options.canReadRecording?.(path) ||
        !this.options.readRecording
      )
        throw new Error('仅支持读取任务录屏文件');
      return { success: true, content: await this.options.readRecording(path) };
    },
    uploadFile: async (localPath: string, remotePath: string) => {
      if (
        !remotePath.startsWith('/data/local/tmp/') ||
        remotePath.includes('..')
      )
        throw new Error('云手机上传仅允许 /data/local/tmp/ 目录');
      const uploadUrl = await this.options.upload(localPath);
      const response = await this.invoke('SendFile', {
        androidInstanceIdList: [this.sessionId],
        sourceFilePath: remotePath,
        uploadType: 'DOWNLOAD_URL',
        uploadUrl,
        autoInstall: false,
        clientToken: randomUUID(),
      });
      const taskId = response.data?.find(
        item => item.androidInstanceId === this.sessionId
      )?.taskId;
      if (!taskId) throw new Error('文件上传未返回目标实例任务');
      await this.waitTask(taskId, 180000);
      return { success: true };
    },
  };
}
