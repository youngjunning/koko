/**
 * ECP 云真机脚本辅助函数库。
 *
 * 设计目标：为调用方提供可复用的设备脚本 API，
 * 让 aliyunCloudPhone 脚本节点里的用户脚本专注于业务逻辑，而非重复解析 XML / 调命令。
 *
 * 纯模块：不依赖 Midway IoC，可在 executor 与单测中直接 import。
 */

import { getCommandOutput } from './command-result';

/** ECP SDK 返回的 UI 元素坐标 */
export interface UIElementBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** ECP SDK 返回的 UI 元素 */
export interface UIElement {
  text: string;
  className?: string;
  contentDesc?: string;
  resourceId?: string;
  bounds: UIElementBounds | string;
  clickable?: boolean;
  type?: string;
  children?: UIElement[];
}

/** ECP SDK getClickableUIElements / getAllUIElements 的返回结构 */
export interface UIElementsResult {
  elements?: UIElement[];
  raw?: string;
  format?: 'json' | 'xml';
  success?: boolean;
  errorMessage?: string;
}

/** ECP session 中本库实际用到的能力（结构化子集，便于单测替身） */
export interface CloudPhoneScriptSession {
  mobile: {
    betaTakeScreenshot(format?: string): Promise<any>;
    tap(x: number, y: number): Promise<any>;
    swipe(
      startX: number,
      startY: number,
      endX: number,
      endY: number,
      durationMs?: number
    ): Promise<any>;
    longPress?(x: number, y: number, durationMs?: number): Promise<any>;
    inputText(text: string): Promise<any>;
    sendKey(key: number | string): Promise<any>;
    getInstalledApps?(
      includeSystem?: boolean,
      includeDisabled?: boolean,
      detail?: boolean
    ): Promise<any>;
    /** 获取当前屏幕上所有可点击的 UI 元素 */
    getClickableUIElements?(timeoutMs?: number): Promise<UIElementsResult>;
    /** 获取当前屏幕上所有 UI 元素 */
    getAllUIElements?(
      timeoutMs?: number,
      format?: 'json' | 'xml'
    ): Promise<UIElementsResult>;
  };
  command: {
    executeCommand(cmd: string, timeoutMs?: number): Promise<any>;
  };
  fileSystem?: {
    uploadFile?(localPath: string, remotePath: string): Promise<any>;
    downloadFile?(remotePath: string, localPath: string): Promise<any>;
  };
}

/** Android KeyEvent 键值：sendKey 走数值键码，避免各版本别名差异 */
const KEYCODE = {
  BACK: 4,
  HOME: 3,
  APP_SWITCH: 187,
  ENTER: 66,
  DEL: 67,
} as const;

/** shell 命令硬上限（ECP 服务端约 10s 会掐断） */
const DEFAULT_SHELL_TIMEOUT_MS = 10_000;

/** uiautomator dump 超时时间 */
const DEFAULT_DUMP_TIMEOUT_MS = 20000;

/** 默认屏幕尺寸：与 mobile_latest 镜像实测一致 */
const DEFAULT_SCREEN_SIZE = { width: 1080, height: 1920 };

export interface CloudPhoneScriptHelpers {
  // 基础动作
  tap(x: number, y: number): Promise<void>;
  swipe(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    durationMs?: number
  ): Promise<void>;
  longPress(x: number, y: number, durationMs?: number): Promise<void>;
  inputText(text: string): Promise<void>;
  pressKey(key: 'back' | 'home' | 'enter' | 'delete' | 'recent'): Promise<void>;
  screenSize(): Promise<{ width: number; height: number }>;

  // UI 定位（uiautomator dump 封装）
  dumpUi(): Promise<string>;
  findByText(
    keywords: string[],
    options?: { clickableOnly?: boolean }
  ): Promise<{ x: number; y: number; text: string } | null>;
  tapText(
    keywords: string[],
    options?: { retry?: number; wait?: number; clickableOnly?: boolean }
  ): Promise<boolean>;
  findByResourceId(
    resourceId: string
  ): Promise<{ x: number; y: number; text: string; resourceId: string } | null>;
  tapByResourceId(
    resourceId: string,
    options?: { retry?: number; wait?: number }
  ): Promise<boolean>;
  waitForText(
    keywords: string[],
    options?: { timeout?: number; interval?: number }
  ): Promise<boolean>;

  // APP 管理
  launchApp(packageName: string): Promise<void>;
  stopApp(packageName: string): Promise<void>;
  clearApp(packageName: string): Promise<void>;
  isInstalled(packageName: string): Promise<boolean>;
  installApk(apkUrl: string, packageName?: string): Promise<void>;
  goHome(): Promise<void>;

  // Shell
  shell(cmd: string, timeoutMs?: number): Promise<string>;
}

export interface CreateScriptHelpersOptions {
  session: CloudPhoneScriptSession;
  /** 每次调用前的中断检查，已 abort 时抛错 */
  ensureAlive: () => void;
  /** 委托给 调用方的安装器（服务端下载 + 上传设备 + pm install） */
  installApk?: (apkUrl: string, packageName?: string) => Promise<void>;
}

export function createScriptHelpers(
  options: CreateScriptHelpersOptions
): CloudPhoneScriptHelpers {
  const { session, ensureAlive, installApk: installApkDelegate } = options;

  const shell = async (cmd: string, timeoutMs?: number): Promise<string> => {
    ensureAlive();
    const effectiveTimeout = timeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS;
    // executeCommand 本身就在 shell 里执行，不需要加 shell 前缀
    const actualCmd = cmd;

    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(
          new Error(
            `[MobileScript] shell 命令超时（${effectiveTimeout}ms）：${cmd}`
          )
        );
      }, effectiveTimeout);

      session.command
        .executeCommand(actualCmd, effectiveTimeout)
        .then((res: any) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(getCommandOutput(res));
        })
        .catch((err: any) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        });
    });
  };

  const dumpUi = async (): Promise<string> => {
    ensureAlive();
    const dumpPath = '/sdcard/cloud_phone_script_window_dump.xml';

    try {
      const dumpOutput = await shell(
        `uiautomator dump ${dumpPath}`,
        DEFAULT_DUMP_TIMEOUT_MS
      );
      const catOutput = await shell(`cat ${dumpPath}`, 5000);
      if (catOutput && catOutput.includes('<hierarchy')) {
        return catOutput;
      }
      throw new Error(
        '[MobileScript] uiautomator dump 返回无效结果。' +
          `dumpOutput=${dumpOutput || '(empty)'}, ` +
          `catOutput=${catOutput || '(empty)'}`
      );
    } catch (err) {
      throw new Error(
        `[MobileScript] uiautomator dump 失败: ${(err as Error)?.message}`
      );
    }
  };

  const parseBounds = (bounds: string): number[] | null => {
    const match = bounds.match(/\[([\d]+),([\d]+)\]\[([\d]+),([\d]+)\]/);
    if (!match) return null;
    return match.slice(1, 5).map(Number);
  };

  const findByText = async (
    keywords: string[],
    options: { clickableOnly?: boolean } = {}
  ): Promise<{ x: number; y: number; text: string } | null> => {
    ensureAlive();
    if (!keywords.length) return null;

    const normalized = keywords.map(k => String(k).trim());

    // 优先使用 SDK 的 getClickableUIElements / getAllUIElements
    const sdkResult = await trySdkFindByText(normalized, options.clickableOnly);
    if (sdkResult) return sdkResult;

    // fallback 到 uiautomator dump
    let xml: string;
    try {
      xml = await dumpUi();
    } catch (dumpErr) {
      // dump 失败时返回 null，让 tapText/waitForText 的重试机制继续工作
      console.warn(
        '[MobileScript] dumpUi 失败，本轮 findByText 返回 null:',
        (dumpErr as Error)?.message
      );
      return null;
    }

    // 不引入 XML 依赖：uiautomator dump 中 node 可能是自闭合 <node .../>，也可能是有子节点的 <node ...>
    const nodeRegex = /<node\s+([^>]+?)(?:\/>|>)/g;
    const xmlElements: UIElement[] = [];
    let match: RegExpExecArray | null;

    while ((match = nodeRegex.exec(xml)) !== null) {
      const attrs = match[1];
      xmlElements.push({
        text: extractAttr(attrs, 'text').trim(),
        contentDesc: extractAttr(attrs, 'content-desc').trim(),
        resourceId: extractAttr(attrs, 'resource-id'),
        className: extractAttr(attrs, 'class'),
        bounds: extractAttr(attrs, 'bounds'),
        clickable: extractAttr(attrs, 'clickable') === 'true',
      });
    }

    // 与 SDK 路径共用打分逻辑：精确匹配 > 可点击 > 短文本
    return pickBestMatch(xmlElements, normalized, options.clickableOnly);
  };

  /**
   * 优先使用 SDK 的 getClickableUIElements / getAllUIElements 获取 UI 元素。
   * 如果 SDK 方法不存在或失败，返回 null，让调用方 fallback 到 uiautomator dump。
   */
  const trySdkFindByText = async (
    normalized: string[],
    clickableOnly?: boolean
  ): Promise<{ x: number; y: number; text: string } | null> => {
    const sdkTimeout = DEFAULT_DUMP_TIMEOUT_MS;

    // 如果要求可点击，优先用 getClickableUIElements
    if (
      clickableOnly &&
      typeof session.mobile.getClickableUIElements === 'function'
    ) {
      try {
        const result = await session.mobile.getClickableUIElements(sdkTimeout);
        console.log(
          `[MobileScript] getClickableUIElements 返回: elements=${
            result?.elements?.length ?? 'undefined'
          }, keys=${result ? Object.keys(result).join(',') : 'null'}`
        );
        if (result?.elements?.length) {
          // 该接口返回的元素本身就都可点击，无需再按 clickable 字段过滤
          const found = pickBestMatch(result.elements, normalized, false);
          if (found) return found;
        }
      } catch (err) {
        console.warn(
          '[MobileScript] getClickableUIElements 失败:',
          (err as Error)?.message
        );
      }
    }

    // 尝试 getAllUIElements
    if (typeof session.mobile.getAllUIElements === 'function') {
      try {
        const result = await session.mobile.getAllUIElements(
          sdkTimeout,
          'json'
        );
        console.log(
          `[MobileScript] getAllUIElements 返回: elements=${
            result?.elements?.length ?? 'undefined'
          }, keys=${result ? Object.keys(result).join(',') : 'null'}`
        );
        if (result?.elements?.length) {
          const found = pickBestMatch(
            result.elements,
            normalized,
            clickableOnly
          );
          if (found) return found;
        }
      } catch (err) {
        console.warn(
          '[MobileScript] getAllUIElements 失败:',
          (err as Error)?.message
        );
      }
    }

    return null;
  };

  /**
   * 从 UI 元素树中挑出最匹配关键词的元素。
   *
   * 打分优先级（避免命中长段说明文字里的同名词）：
   * 1. 关键词在 keywords 中的顺序（前面的优先）
   * 2. 精确匹配 > 前缀匹配 > 包含匹配
   * 3. 可点击元素优先
   * 4. 文本越短越优先（长段落是说明文字，不是按钮）
   */
  const pickBestMatch = (
    elements: UIElement[],
    normalized: string[],
    clickableOnly?: boolean
  ): { x: number; y: number; text: string } | null => {
    let best: {
      score: number;
      x: number;
      y: number;
      text: string;
      className?: string;
      resourceId?: string;
      clickable: boolean;
      type?: string;
    } | null = null;

    const visit = (list: UIElement[]) => {
      for (const el of list) {
        const rawText = String(el.text || '').trim();
        // SDK 会把 resourceId 尾段拼在 text 后面，如 "同意 btn_privacy_dialog_positive"
        const text = stripResourceIdSuffix(rawText, el.resourceId);
        const desc = String(el.contentDesc || '').trim();
        const isClickable = isClickableElement(el);

        if ((!clickableOnly || isClickable) && (text || desc)) {
          for (let i = 0; i < normalized.length; i++) {
            const keyword = normalized[i];
            if (!keyword) continue;

            const matchScore = scoreMatch(text, desc, keyword);
            if (matchScore <= 0) continue;

            const bounds = normalizeBounds(el.bounds);
            if (!bounds) continue;

            // 关键词顺序权重最高，其次匹配质量，再是可点击，最后短文本
            const score =
              (normalized.length - i) * 10_000 +
              matchScore +
              (isClickable ? 2000 : 0) -
              Math.min((text || desc).length, 400);

            if (!best || score > best.score) {
              const [x1, y1, x2, y2] = bounds;
              best = {
                score,
                x: Math.round((x1 + x2) / 2),
                y: Math.round((y1 + y2) / 2),
                text: text || desc,
                className: el.className,
                resourceId: el.resourceId,
                clickable: el.clickable === true,
                type: el.type,
              };
            }
            break; // 同一元素只按最优先命中的关键词计分
          }
        }

        if (el.children?.length) visit(el.children);
      }
    };

    visit(elements);
    if (!best) return null;
    const { x, y, text, className, resourceId, clickable, type } = best;
    console.log(
      `[MobileScript] 选中元素: text="${text}", className="${
        className ?? ''
      }", resourceId="${resourceId ?? ''}", clickable=${clickable}, type=${
        type ?? ''
      }, point=(${x}, ${y})`
    );
    return { x, y, text };
  };

  /**
   * 判断两个 resourceId 是否匹配。
   * 支持完整 ID（如 com.example.app:id/btn）或尾段（如 btn）匹配，完整 ID 优先。
   */
  const matchResourceId = (
    elementId: string | undefined,
    targetId: string
  ): boolean => {
    if (!elementId || !targetId) return false;
    if (elementId === targetId) return true;
    const elementSuffix = elementId.split('/').pop();
    const targetSuffix = targetId.split('/').pop();
    return !!elementSuffix && !!targetSuffix && elementSuffix === targetSuffix;
  };

  /**
   * 从 SDK 返回的元素树中按 resourceId 查找元素。
   */
  const findInElementsByResourceId = (
    elements: UIElement[] | undefined,
    resourceId: string
  ): { x: number; y: number; text: string; resourceId: string } | null => {
    if (!elements?.length) return null;
    for (const el of elements) {
      if (matchResourceId(el.resourceId, resourceId)) {
        const bounds = normalizeBounds(el.bounds);
        if (!bounds) continue;
        const [x1, y1, x2, y2] = bounds;
        return {
          x: Math.round((x1 + x2) / 2),
          y: Math.round((y1 + y2) / 2),
          text: stripResourceIdSuffix(
            String(el.text || '').trim(),
            el.resourceId
          ),
          resourceId: el.resourceId || '',
        };
      }
      if (el.children?.length) {
        const found = findInElementsByResourceId(el.children, resourceId);
        if (found) return found;
      }
    }
    return null;
  };

  /**
   * 优先使用 SDK 的 getAllUIElements / getClickableUIElements 按 resourceId 查找元素。
   */
  const trySdkFindByResourceId = async (
    resourceId: string
  ): Promise<{
    x: number;
    y: number;
    text: string;
    resourceId: string;
  } | null> => {
    const sdkTimeout = DEFAULT_DUMP_TIMEOUT_MS;

    // 优先 getAllUIElements，覆盖范围更大
    if (typeof session.mobile.getAllUIElements === 'function') {
      try {
        const result = await session.mobile.getAllUIElements(
          sdkTimeout,
          'json'
        );
        console.log(
          `[MobileScript] getAllUIElements(resourceId) 返回: elements=${
            result?.elements?.length ?? 'undefined'
          }`
        );
        const found = findInElementsByResourceId(result?.elements, resourceId);
        if (found) return found;
      } catch (err) {
        console.warn(
          '[MobileScript] getAllUIElements(resourceId) 失败:',
          (err as Error)?.message
        );
      }
    }

    // 再试 getClickableUIElements
    if (typeof session.mobile.getClickableUIElements === 'function') {
      try {
        const result = await session.mobile.getClickableUIElements(sdkTimeout);
        console.log(
          `[MobileScript] getClickableUIElements(resourceId) 返回: elements=${
            result?.elements?.length ?? 'undefined'
          }`
        );
        const found = findInElementsByResourceId(result?.elements, resourceId);
        if (found) return found;
      } catch (err) {
        console.warn(
          '[MobileScript] getClickableUIElements(resourceId) 失败:',
          (err as Error)?.message
        );
      }
    }

    return null;
  };

  /**
   * 按 resourceId 查找元素并返回中心坐标。
   * 优先使用 SDK，fallback 到 uiautomator dump。
   */
  const findByResourceId = async (
    resourceId: string
  ): Promise<{
    x: number;
    y: number;
    text: string;
    resourceId: string;
  } | null> => {
    ensureAlive();
    if (!resourceId) return null;

    // 优先使用 SDK
    const sdkResult = await trySdkFindByResourceId(resourceId);
    if (sdkResult) {
      console.log(
        `[MobileScript] 按 resourceId 选中元素: resourceId="${sdkResult.resourceId}", text="${sdkResult.text}", point=(${sdkResult.x}, ${sdkResult.y})`
      );
      return sdkResult;
    }

    // fallback 到 uiautomator dump
    let xml: string;
    try {
      xml = await dumpUi();
    } catch (dumpErr) {
      console.warn(
        '[MobileScript] dumpUi 失败，本轮 findByResourceId 返回 null:',
        (dumpErr as Error)?.message
      );
      return null;
    }

    const nodeRegex = /<node\s+([^>]+?)(?:\/>|>)/g;
    let match: RegExpExecArray | null;

    while ((match = nodeRegex.exec(xml)) !== null) {
      const attrs = match[1];
      const id = extractAttr(attrs, 'resource-id');
      if (!matchResourceId(id, resourceId)) continue;

      const boundsStr = extractAttr(attrs, 'bounds');
      const bounds = parseBounds(boundsStr);
      if (!bounds) continue;

      const [x1, y1, x2, y2] = bounds;
      const found = {
        x: Math.round((x1 + x2) / 2),
        y: Math.round((y1 + y2) / 2),
        text: extractAttr(attrs, 'text').trim(),
        resourceId: id,
      };
      console.log(
        `[MobileScript] 按 resourceId 选中元素: resourceId="${found.resourceId}", text="${found.text}", point=(${found.x}, ${found.y})`
      );
      return found;
    }

    return null;
  };

  /**
   * 把 SDK 返回的 bounds（可能是对象或字符串）统一转成 [left, top, right, bottom]。
   */
  const normalizeBounds = (
    bounds: UIElementBounds | string
  ): number[] | null => {
    if (!bounds) return null;

    // 对象形式：{ left, top, right, bottom }
    if (typeof bounds === 'object' && bounds !== null) {
      const b = bounds as UIElementBounds;
      if (
        typeof b.left === 'number' &&
        typeof b.top === 'number' &&
        typeof b.right === 'number' &&
        typeof b.bottom === 'number'
      ) {
        return [b.left, b.top, b.right, b.bottom];
      }
    }

    // 字符串形式："[x1,y1][x2,y2]"
    if (typeof bounds === 'string') {
      return parseBounds(bounds);
    }

    return null;
  };

  const tap = async (x: number, y: number): Promise<void> => {
    ensureAlive();
    await session.mobile.tap(Math.round(x), Math.round(y));
  };

  const swipe = async (
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    durationMs = 300
  ): Promise<void> => {
    ensureAlive();
    await session.mobile.swipe(
      Math.round(x1),
      Math.round(y1),
      Math.round(x2),
      Math.round(y2),
      durationMs
    );
  };

  const longPress = async (
    x: number,
    y: number,
    durationMs = 1000
  ): Promise<void> => {
    ensureAlive();
    const rx = Math.round(x);
    const ry = Math.round(y);
    if (typeof session.mobile.longPress === 'function') {
      await session.mobile.longPress(rx, ry, durationMs);
      return;
    }
    // SDK 未提供 longPress 时，用同点位长时 swipe 等价实现
    await session.mobile.swipe(rx, ry, rx, ry, durationMs);
  };

  const inputText = async (text: string): Promise<void> => {
    ensureAlive();
    await session.mobile.inputText(text);
  };

  const pressKey = async (
    key: 'back' | 'home' | 'enter' | 'delete' | 'recent'
  ): Promise<void> => {
    ensureAlive();
    const code = resolveKeyCode(key);
    await session.mobile.sendKey(code);
  };

  const screenSize = async (): Promise<{ width: number; height: number }> => {
    ensureAlive();
    try {
      const output = await shell('wm size');
      const match = output.match(/Physical size:\s*(\d+)x(\d+)/i);
      if (match) {
        return { width: Number(match[1]), height: Number(match[2]) };
      }
      const matchOverride = output.match(/Override size:\s*(\d+)x(\d+)/i);
      if (matchOverride) {
        return {
          width: Number(matchOverride[1]),
          height: Number(matchOverride[2]),
        };
      }
    } catch (err) {
      console.warn('[MobileScript] 获取屏幕尺寸失败，使用默认值', err);
    }
    return { ...DEFAULT_SCREEN_SIZE };
  };

  const tapText = async (
    keywords: string[],
    options: { retry?: number; wait?: number; clickableOnly?: boolean } = {}
  ): Promise<boolean> => {
    ensureAlive();
    const retry = options.retry ?? 1;
    const wait = options.wait ?? 1000;

    for (let i = 0; i < retry; i++) {
      const found = await findByText(keywords, {
        clickableOnly: options.clickableOnly,
      });
      if (found) {
        await tap(found.x, found.y);
        return true;
      }
      if (i < retry - 1) {
        await sleep(wait);
      }
    }
    return false;
  };

  const tapByResourceId = async (
    resourceId: string,
    options: { retry?: number; wait?: number } = {}
  ): Promise<boolean> => {
    ensureAlive();
    const retry = options.retry ?? 1;
    const wait = options.wait ?? 1000;

    for (let i = 0; i < retry; i++) {
      const found = await findByResourceId(resourceId);
      if (found) {
        await tap(found.x, found.y);
        return true;
      }
      if (i < retry - 1) {
        await sleep(wait);
      }
    }
    return false;
  };

  const waitForText = async (
    keywords: string[],
    options: { timeout?: number; interval?: number } = {}
  ): Promise<boolean> => {
    ensureAlive();
    const timeout = options.timeout ?? 10_000;
    const interval = options.interval ?? 1000;
    const start = Date.now();

    while (Date.now() - start < timeout) {
      const found = await findByText(keywords);
      if (found) return true;
      await sleep(interval);
    }
    return false;
  };

  const launchApp = async (packageName: string): Promise<void> => {
    ensureAlive();
    await shell(
      `monkey -p ${packageName} -c android.intent.category.LAUNCHER 1`
    );
  };

  const stopApp = async (packageName: string): Promise<void> => {
    ensureAlive();
    await shell(`am force-stop ${packageName}`);
  };

  const clearApp = async (packageName: string): Promise<void> => {
    ensureAlive();
    await shell(`pm clear ${packageName}`);
  };

  const isInstalled = async (packageName: string): Promise<boolean> => {
    ensureAlive();
    // 优先用 SDK 方法：命令返回值可能因权限/输出格式误判
    if (typeof session.mobile.getInstalledApps === 'function') {
      try {
        const apps = await session.mobile.getInstalledApps(true, false, false);
        const list = Array.isArray(apps) ? apps : apps?.data;
        if (Array.isArray(list)) {
          return list.some(
            (app: any) =>
              app?.packageName === packageName || app === packageName
          );
        }
      } catch (err) {
        console.warn(
          '[MobileScript] getInstalledApps 失败，回退到 pm list',
          err
        );
      }
    }

    try {
      const output = await shell(`pm list packages ${packageName}`);
      return output.includes(`package:${packageName}`);
    } catch {
      return false;
    }
  };

  const installApk = async (
    apkUrl: string,
    packageName?: string
  ): Promise<void> => {
    ensureAlive();
    if (!installApkDelegate) {
      throw new Error(
        '[MobileScript] installApk 未注入：脚本中无法直接安装 APK，' +
          '请在前置「云真机」节点配置 apkUrl，或联系管理员开启装包能力。'
      );
    }
    await installApkDelegate(apkUrl, packageName);
  };

  const goHome = async (): Promise<void> => {
    ensureAlive();
    await session.mobile.sendKey(KEYCODE.HOME);
  };

  return {
    tap,
    swipe,
    longPress,
    inputText,
    pressKey,
    screenSize,
    dumpUi,
    findByText,
    tapText,
    findByResourceId,
    tapByResourceId,
    waitForText,
    launchApp,
    stopApp,
    clearApp,
    isInstalled,
    installApk,
    goHome,
    shell,
  };
}

function resolveKeyCode(key: string): number {
  const normalized = String(key || '')
    .trim()
    .toLowerCase();
  switch (normalized) {
    case 'back':
      return KEYCODE.BACK;
    case 'home':
      return KEYCODE.HOME;
    case 'recent':
      return KEYCODE.APP_SWITCH;
    case 'enter':
      return KEYCODE.ENTER;
    case 'delete':
      return KEYCODE.DEL;
    default:
      console.warn(`[MobileScript] 未识别按键 "${key}"，回退为 ENTER`);
      return KEYCODE.ENTER;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * 从 XML 标签属性串中提取指定属性值。
 * 支持 text="..."、content-desc="..." 等可能含空格的属性。
 */
function extractAttr(attrString: string, name: string): string {
  const regex = new RegExp(
    `${name.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&')}="([^"]*)"`
  );
  const match = attrString.match(regex);
  return match ? match[1] : '';
}

/**
 * SDK 会把 resourceId 尾段拼在 text 后面，如：
 *   text="同意 btn_privacy_dialog_positive"
 *   resourceId="com.example.app:id/btn_privacy_dialog_positive"
 * 去除这个尾段，只保留真正的可见文本，使精确匹配能命中。
 */
function stripResourceIdSuffix(text: string, resourceId?: string): string {
  if (!text || !resourceId) return text;
  const idSuffix = resourceId.split('/').pop();
  if (!idSuffix) return text;
  if (text === idSuffix) return text;
  if (text.endsWith(idSuffix)) {
    return text.slice(0, text.length - idSuffix.length).trim();
  }
  return text;
}

/**
 * 给单个元素的文本与关键词打匹配质量分，0 表示不匹配。
 * 精确匹配 > 前缀匹配 > 包含匹配，避免长段说明文字护住短按钮。
 */
function scoreMatch(text: string, desc: string, keyword: string): number {
  if (text === keyword || desc === keyword) return 5000;
  if (text.startsWith(keyword) || desc.startsWith(keyword)) return 3000;
  if (text.includes(keyword) || desc.includes(keyword)) return 1000;
  return 0;
}

/**
 * 综合判断一个元素是否是可点击的按钮/控件。
 * 除了 SDK/XML 显式标记的 clickable 字段，还会通过 className 和 resourceId 判断。
 */
function isClickableElement(el: UIElement): boolean {
  if (el.clickable === true) return true;
  if (el.type === 'clickable') return true;

  const className = String(el.className || '').toLowerCase();
  if (
    className.includes('button') ||
    className.includes('switch') ||
    className.includes('checkbox') ||
    className.includes('radiobutton') ||
    className.includes('togglebutton') ||
    className.includes('compoundbutton')
  ) {
    return true;
  }

  const resourceId = String(el.resourceId || '').toLowerCase();
  if (
    resourceId.includes('btn') ||
    resourceId.includes('button') ||
    resourceId.includes('positive') ||
    resourceId.includes('negative') ||
    resourceId.includes('confirm') ||
    resourceId.includes('cancel') ||
    resourceId.includes('/ok') ||
    resourceId.includes('/close')
  ) {
    return true;
  }

  return false;
}
