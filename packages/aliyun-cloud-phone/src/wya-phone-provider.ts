export interface WyaPhoneSize {
  width: number;
  height: number;
}

export interface WyaPhoneCommand {
  executeCommand(command: string, timeoutMs?: number): Promise<any>;
}

export interface WyaPhoneMobile {
  getAllUIElements?(timeoutMs: number, format: 'xml'): Promise<{ success?: boolean; raw?: string }>;
  betaTakeScreenshot(format?: string): Promise<any>;
  tap(x: number, y: number): Promise<any>;
  longPress?(x: number, y: number, durationMs?: number): Promise<any>;
  swipe(startX: number, startY: number, endX: number, endY: number, durationMs?: number): Promise<any>;
  inputText(text: string): Promise<any>;
  replaceText?(text: string): Promise<any>;
  sendKey(key: number | string): Promise<any>;
}

export interface WyaPhoneHandle {
  deviceSize?: WyaPhoneSize;
  screenshotFormat?: 'jpeg' | 'png';
  command?: WyaPhoneCommand;
  mobile: WyaPhoneMobile;
}

export interface WyaPhoneTextOptions {
  target?: { center?: number[] };
  replace?: boolean;
  autoDismissKeyboard?: boolean;
  focusOnly?: boolean;
}

export interface WyaDeviceContext {
  signal?: AbortSignal;
}

export interface WyaDeviceProvider {
  readonly id: string;
  readonly screenSize: WyaPhoneSize;
  screenshot(context?: WyaDeviceContext): Promise<{ dataUrl: string; mimeType: 'image/jpeg' | 'image/png' }>;
  tap(input: { x: number; y: number }, context?: WyaDeviceContext): Promise<void>;
  typeText(input: {
    x?: number;
    y?: number;
    text: string;
    replace?: boolean;
    autoDismissKeyboard?: boolean;
  }, context?: WyaDeviceContext): Promise<void>;
  swipe(input: {
    startX: number;
    startY: number;
    endX: number;
    endY: number;
    durationMs?: number;
  }, context?: WyaDeviceContext): Promise<void>;
  back(context?: WyaDeviceContext): Promise<void>;
}

const DEFAULT_SIZE: WyaPhoneSize = { width: 1080, height: 1920 };
const BACK_KEY = 4;

function commandOutput(result: any): string {
  const value = result?.output ?? result?.stdout;
  if (typeof value === 'string') return value;
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) return value.toString('utf8');
  return value === undefined || value === null ? '' : String(value);
}

function screenshotDataUrl(payload: any, format: 'jpeg' | 'png'): string {
  const bytes = payload?.data ?? payload?.imageBytes ?? payload?.content;
  if (!bytes) throw new Error(`WYA_SCREENSHOT_FAILED:${payload?.errorMessage || 'NO_DATA'}`);
  const prefix = `data:image/${format};base64,`;
  if (typeof bytes === 'string')
    return /^data:image\/\w+;base64,/.test(bytes) ? bytes : `${prefix}${bytes}`;
  const base64 = Buffer.isBuffer(bytes)
    ? bytes.toString('base64')
    : Buffer.from(bytes).toString('base64');
  return `${prefix}${base64}`;
}

function assertActionSuccess(result: any, action: string): void {
  if (result?.success === false || (typeof result?.exitCode === 'number' && result.exitCode !== 0))
    throw new Error(`WYA_${action}_FAILED:${result?.errorMessage || result?.stderr || result?.output || 'COMMAND_FAILED'}`);
}

/** Raw WYA actions with consistent error and text-input semantics. */
export class WyaPhonePrimitives {
  readonly screenSize: WyaPhoneSize;
  private readonly imageFormat: 'jpeg' | 'png';

  constructor(private readonly handle: WyaPhoneHandle,
    options: { size?: WyaPhoneSize; imageFormat?: 'jpeg' | 'png' } = {}) {
    if (!handle?.mobile) throw new Error('WYA_PHONE_SESSION_REQUIRED');
    this.screenSize = options.size ?? handle.deviceSize ?? DEFAULT_SIZE;
    this.imageFormat = options.imageFormat ?? handle.screenshotFormat ?? 'jpeg';
  }

  async screenshot(): Promise<{ dataUrl: string; mimeType: 'image/jpeg' | 'image/png' }> {
    const result = await this.handle.mobile.betaTakeScreenshot(this.imageFormat);
    return { dataUrl: screenshotDataUrl(result, this.imageFormat), mimeType: `image/${this.imageFormat}` };
  }

  async screenshotBase64(): Promise<string> {
    return (await this.screenshot()).dataUrl;
  }

  async tap(x: number, y: number): Promise<void> {
    assertActionSuccess(await this.handle.mobile.tap(x, y), 'TAP');
  }

  async swipe(startX: number, startY: number, endX: number, endY: number,
    durationMs = 300): Promise<void> {
    assertActionSuccess(await this.handle.mobile.swipe(startX, startY, endX, endY, durationMs), 'SWIPE');
  }

  async back(): Promise<void> {
    assertActionSuccess(await this.handle.mobile.sendKey(BACK_KEY), 'BACK');
  }

  async typeText(value: string, options: WyaPhoneTextOptions = {}): Promise<void> {
    await this.focusInput(options.target);
    if (options.focusOnly) return;
    if (options.replace && this.handle.mobile.replaceText &&
        /^[\x20-\x7E]*$/.test(value) && !value.includes('%s')) {
      assertActionSuccess(await this.handle.mobile.replaceText(value), 'INPUT');
    } else {
      if (options.replace) await this.clearFocusedInput();
      assertActionSuccess(await this.handle.mobile.inputText(value), 'INPUT');
    }
    if (options.autoDismissKeyboard !== false) await this.dismissKeyboardIfShown();
  }

  async clearInput(target?: { center?: number[] }): Promise<void> {
    await this.focusInput(target);
    await this.clearFocusedInput();
  }

  private async focusInput(target?: { center?: number[] }): Promise<void> {
    if (!target) return;
    const center = target.center;
    if (!center || center.length !== 2 || !center.every(Number.isFinite))
      throw new Error('WYA_INPUT_TARGET_INVALID');
    await this.tap(Math.round(center[0]), Math.round(center[1]));
  }

  private async clearFocusedInput(): Promise<void> {
    if (!this.handle.command) throw new Error('WYA_COMMAND_CAPABILITY_REQUIRED:CLEAR_INPUT');
    assertActionSuccess(await this.handle.command.executeCommand(
      'input keycombination 113 123 && input keycombination 113 59 122 && input keyevent 67', 10000), 'CLEAR_INPUT');
  }

  private async dismissKeyboardIfShown(): Promise<void> {
    if (!this.handle.command) throw new Error('WYA_COMMAND_CAPABILITY_REQUIRED:DISMISS_KEYBOARD');
    const result = await this.handle.command.executeCommand(
      'dumpsys input_method | grep -E "mInputShown=|mIsInputViewShown=" || true', 5000);
    assertActionSuccess(result, 'KEYBOARD_STATE');
    const state = commandOutput(result);
    const shown = /\bmInputShown=(true|false)\b/.exec(state);
    if (shown ? shown[1] === 'true' : /\bmIsInputViewShown=true\b/.test(state)) await this.back();
  }
}

export function createWyaDeviceProvider(handle: WyaPhoneHandle,
  options: { size?: WyaPhoneSize; imageFormat?: 'jpeg' | 'png' } = {}): WyaDeviceProvider {
  const primitives = new WyaPhonePrimitives(handle, options);
  const provider: WyaDeviceProvider = {
    id: 'wya',
    screenSize: Object.freeze({ ...primitives.screenSize }),
    screenshot: () => primitives.screenshot(),
    tap: input => primitives.tap(input.x, input.y),
    typeText: input => primitives.typeText(input.text, {
      target: input.x === undefined || input.y === undefined ? undefined : { center: [input.x, input.y] },
      replace: input.replace,
      autoDismissKeyboard: input.autoDismissKeyboard,
    }),
    swipe: input => primitives.swipe(input.startX, input.startY, input.endX, input.endY, input.durationMs),
    back: () => primitives.back(),
  };
  return Object.freeze(provider);
}
