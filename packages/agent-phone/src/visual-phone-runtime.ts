export interface PhoneScreenSize {
  width: number;
  height: number;
}

export interface VisualPhoneScreenshot {
  dataUrl: string;
  mimeType: 'image/jpeg' | 'image/png';
  width: number;
  height: number;
}

export interface VisualPhoneProviderContext {
  signal?: AbortSignal;
}

export interface VisualPhoneDeviceProvider {
  readonly id: string;
  readonly screenSize: PhoneScreenSize;
  screenshot(context?: VisualPhoneProviderContext): Promise<{
    dataUrl: string;
    mimeType: 'image/jpeg' | 'image/png';
  }>;
  tap(input: { x: number; y: number }, context?: VisualPhoneProviderContext): Promise<void>;
  typeText(input: {
    x?: number;
    y?: number;
    text: string;
    replace?: boolean;
    autoDismissKeyboard?: boolean;
  }, context?: VisualPhoneProviderContext): Promise<void>;
  swipe(input: {
    startX: number;
    startY: number;
    endX: number;
    endY: number;
    durationMs?: number;
  }, context?: VisualPhoneProviderContext): Promise<void>;
  back(context?: VisualPhoneProviderContext): Promise<void>;
}

export type VisualPhoneOperation =
  | { action: 'tap' | 'query'; x: number; y: number }
  | { action: 'input'; x: number; y: number; text: string }
  | { action: 'swipe'; x: number; y: number; endX: number; endY: number }
  | { action: 'back' }
  | { action: 'wait'; ms: number };

export interface VisualPhoneRuntimeOptions {
  provider: VisualPhoneDeviceProvider;
  sleep?: (ms: number) => Promise<void>;
}

function assertCoordinate(value: number, name: string): void {
  if (!Number.isFinite(value) || value < 0 || value > 1000)
    throw new Error(`Phone operation ${name} must be between 0 and 1000.`);
}

function pixel(value: number, length: number): number {
  return Math.min(length - 1, Math.max(0, Math.round(value * length / 1000)));
}

function assertProvider(provider: VisualPhoneDeviceProvider): void {
  if (!provider || typeof provider.id !== 'string' || !provider.id)
    throw new Error('Visual Phone runtime requires a named provider.');
  const { width, height } = provider.screenSize || {} as PhoneScreenSize;
  if (!Number.isInteger(width) || width < 1 || !Number.isInteger(height) || height < 1)
    throw new Error('Visual Phone provider requires a positive integer screen size.');
}

/** Framework-neutral visual-phone execution used by Phone Agent hosts. */
export function createVisualPhoneRuntime(options: VisualPhoneRuntimeOptions) {
  assertProvider(options?.provider);
  const provider = options.provider;
  const sleep = options.sleep || ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const point = (x: number, y: number) => {
    assertCoordinate(x, 'x');
    assertCoordinate(y, 'y');
    return {
      x: pixel(x, provider.screenSize.width),
      y: pixel(y, provider.screenSize.height),
    };
  };

  return Object.freeze({
    providerId: provider.id,
    screenSize: Object.freeze({ ...provider.screenSize }),
    async observe(context: VisualPhoneProviderContext = {}): Promise<VisualPhoneScreenshot> {
      context.signal?.throwIfAborted();
      const screenshot = await provider.screenshot(context);
      context.signal?.throwIfAborted();
      if (!/^data:image\/(?:jpeg|png);base64,/.test(screenshot.dataUrl))
        throw new Error('Visual Phone provider returned an invalid screenshot data URL.');
      return { ...screenshot, ...provider.screenSize };
    },
    async focus(input: { x: number; y: number }, context: VisualPhoneProviderContext = {}): Promise<void> {
      context.signal?.throwIfAborted();
      await provider.tap(point(input.x, input.y), context);
      context.signal?.throwIfAborted();
    },
    async execute(operation: VisualPhoneOperation, executionOptions: {
      focusInput?: boolean;
      autoDismissKeyboard?: boolean;
      signal?: AbortSignal;
    } = {}): Promise<void> {
      const context = { signal: executionOptions.signal };
      context.signal?.throwIfAborted();
      switch (operation.action) {
        case 'tap':
        case 'query':
          await provider.tap(point(operation.x, operation.y), context);
          break;
        case 'input': {
          if (typeof operation.text !== 'string' || !operation.text)
            throw new Error('Phone input operation requires text.');
          const target = point(operation.x, operation.y);
          await provider.typeText({
            ...(executionOptions.focusInput === false ? {} : target),
            text: operation.text,
            replace: true,
            autoDismissKeyboard: executionOptions.autoDismissKeyboard !== false,
          }, context);
          break;
        }
        case 'swipe': {
          const start = point(operation.x, operation.y);
          const end = point(operation.endX, operation.endY);
          await provider.swipe({ startX: start.x, startY: start.y,
            endX: end.x, endY: end.y, durationMs: 300 }, context);
          break;
        }
        case 'back':
          await provider.back(context);
          break;
        case 'wait':
          if (!Number.isInteger(operation.ms) || operation.ms < 100 || operation.ms > 3000)
            throw new Error('Phone wait operation must be an integer between 100 and 3000 milliseconds.');
          await sleep(operation.ms);
          break;
        default:
          throw new Error('Unsupported visual phone operation.');
      }
      context.signal?.throwIfAborted();
    },
  });
}
