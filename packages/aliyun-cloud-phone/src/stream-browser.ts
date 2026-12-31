export interface WyaStreamBrowserLaunchOptions {
  executablePath: string;
  headless: true;
  args: string[];
  timeout: number;
  env: NodeJS.ProcessEnv;
}

export interface WyaStreamBrowserHost<Browser> {
  executablePath?: string;
  loadLauncher(): Promise<(options: WyaStreamBrowserLaunchOptions) => Promise<Browser>>;
  linux?: {
    loadArgs(): Promise<readonly string[]>;
    prepareExecutable(): Promise<{ executablePath: string; directory: string }>;
    prepareEnvironment(directory?: string): Promise<NodeJS.ProcessEnv>;
    cleanup(directory?: string): Promise<void>;
  };
}

const MACOS_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const EXCLUDED_LINUX_ARGS = new Set([
  '--disable-web-security',
  '--allow-running-insecure-content',
  '--single-process',
]);

/** The real Playwright launch checks the binary, its libraries and the host's process permissions. */
export async function launchWyaStreamBrowser<Browser>(host: WyaStreamBrowserHost<Browser>) {
  const linux = process.platform === 'linux' ? host.linux : undefined;
  let directory: string | undefined;
  let stage = 'module-import';
  try {
    const launch = await host.loadLauncher();
    const linuxArgs = await linux?.loadArgs();
    let executablePath = host.executablePath;
    if (!executablePath && process.platform === 'darwin') executablePath = MACOS_CHROME;
    if (!executablePath && linux) {
      stage = 'chromium-extraction';
      const prepared = await linux.prepareExecutable();
      executablePath = prepared.executablePath;
      directory = prepared.directory;
    }
    if (!executablePath) {
      throw new Error('ALIYUN_CLOUD_PHONE_STREAM_BROWSER_UNSUPPORTED');
    }

    stage = 'browser-environment';
    const env = linux ? await linux.prepareEnvironment(directory) : { ...process.env };
    stage = 'browser-launch';
    const started = Date.now();
    const browser = await launch({
      executablePath,
      headless: true,
      args: linuxArgs ? linuxArgs.filter(arg => !EXCLUDED_LINUX_ARGS.has(arg)) : ['--disable-dev-shm-usage'],
      timeout: 20_000,
      env,
    });
    return { browser, directory, launchMs: Date.now() - started };
  } catch (cause) {
    try {
      await linux?.cleanup(directory);
    } catch {
      // Preserve the startup failure when temporary files cannot be removed.
    }
    const missing = /error while loading shared libraries: ([a-zA-Z0-9_.-]+)/.exec(
      cause instanceof Error ? cause.message : String(cause)
    );
    const message = 'ALIYUN_CLOUD_PHONE_STREAM_BROWSER_START_FAILED' + (missing ? ':' + missing[1] : '');
    throw Object.assign(new Error(message, { cause }), { stage });
  }
}
