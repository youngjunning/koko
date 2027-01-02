import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const DEFAULT_TIMEOUT_MS = 10_000;
const UI_DUMP_PATH = '/sdcard/koko-station-window.xml';
const SCREENSHOT_PATH = '/sdcard/koko-station-screen.png';
const UI_DUMP_ATTEMPTS = 2;
const UI_DUMP_RETRY_DELAY_MS = 200;
const SCREENRECORD_TIME_LIMIT_SECONDS = 1;

function outputText(value) {
  return Buffer.isBuffer(value) ? value.toString('utf8') : String(value ?? '');
}

function errorText(error) {
  return [error?.message, error?.stderr, error?.stdout]
    .filter(value => value !== undefined && value !== null)
    .map(value => outputText(value))
    .join('\n');
}

function isDeviceUnavailableError(error) {
  return /device\s+(?:'.*?'\s+)?(?:not found|offline)|no devices?\/emulators found|closed|disconnected|transport.*(?:closed|reset)|(?:adb_usb_connection|undefined error|read failed)|cannot connect to daemon/i.test(errorText(error));
}

function deviceUnavailableError(error, phase = 'command') {
  const wrapped = new Error(`ADB device became unavailable during ${phase}; the USB/ADB transport likely reset while the device was sending data.`, { cause: error });
  wrapped.code = 'ADB_DEVICE_UNAVAILABLE';
  wrapped.phase = phase;
  return wrapped;
}

function decodeH264Frame(input, ffmpegPath = 'ffmpeg') {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-f', 'h264', '-i', 'pipe:0',
      '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.on('data', chunk => stderr.push(chunk));
    child.once('error', reject);
    child.once('close', code => {
      const frame = lastCompletePng(Buffer.concat(stdout));
      if (frame) return resolve(frame);
      if (code === 0) return reject(new Error('ffmpeg did not produce a complete PNG frame'));
      reject(new Error(`ffmpeg could not decode the screenrecord frame${stderr.length ? `: ${Buffer.concat(stderr).toString('utf8').trim()}` : ''}`));
    });
    child.stdin.on('error', reject);
    child.stdin.end(input);
  });
}

function parseBounds(value) {
  const match = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/.exec(value ?? '');
  if (!match) return undefined;
  const [, left, top, right, bottom] = match.map(Number);
  if (right <= left || bottom <= top) return undefined;
  return { left, top, right, bottom };
}

function attribute(source, name) {
  const match = new RegExp(`\\b${name}="([^"]*)"`).exec(source);
  return match?.[1] ?? '';
}

function actionableNode(source) {
  return !!parseBounds(attribute(source, 'bounds')) && (
    attribute(source, 'clickable') === 'true' ||
    attribute(source, 'focusable') === 'true' ||
    attribute(source, 'long-clickable') === 'true' ||
    attribute(source, 'editable') === 'true' ||
    attribute(source, 'class').endsWith('EditText')
  );
}

function decorateHierarchy(xml) {
  const refs = new Map();
  let sequence = 0;
  const hierarchy = xml.replace(/<node\b([^>]*?)(\/?)>/g, (whole, source, closing) => {
    if (!actionableNode(source)) return whole;
    const ref = '@e' + (++sequence);
    refs.set(ref, {
      bounds: parseBounds(attribute(source, 'bounds')),
      editable: attribute(source, 'class').endsWith('EditText') || attribute(source, 'editable') === 'true',
    });
    return `<node ref="${ref}"${source}${closing}>`;
  });
  if (!sequence) throw new Error('ADB UI hierarchy contains no actionable nodes.');
  return { hierarchy, refs };
}

function encodeAndroidText(value) {
  return value.replace(/%/g, '%25').replace(/ /g, '%s');
}

function containsNonAscii(value) {
  return [...value].some(character => character.codePointAt(0) > 0x7f);
}

function assertLease(context, deviceId) {
  if (!context?.lease?.leaseId || context.lease.deviceId !== deviceId)
    throw new Error('Phone Agent lease does not match the ADB device.');
  context.signal?.throwIfAborted();
}

function parseScreenSize(value) {
  const matches = [...value.matchAll(/(?:Physical|Override) size:\s*(\d+)x(\d+)/g)];
  const match = matches.at(-1);
  if (!match) throw new Error('ADB did not report a valid screen size.');
  return { width: Number(match[1]), height: Number(match[2]) };
}

function isCompletePng(bytes) {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.length < signature.length || !signature.every((value, index) => bytes[index] === value)) return false;
  let offset = signature.length;
  while (offset + 12 <= bytes.length) {
    const length = ((bytes[offset] << 24) >>> 0) | (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) | bytes[offset + 3];
    const end = offset + 12 + length;
    if (!Number.isSafeInteger(end) || end > bytes.length) return false;
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
    if (type === 'IEND') return length === 0 && end === bytes.length;
    offset = end;
  }
  return false;
}

function lastCompletePng(bytes) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  let cursor = 0;
  let last;
  while (cursor < bytes.length) {
    const start = bytes.indexOf(signature, cursor);
    if (start < 0) break;
    let offset = start + signature.length;
    while (offset + 12 <= bytes.length) {
      const length = ((bytes[offset] << 24) >>> 0) | (bytes[offset + 1] << 16) |
        (bytes[offset + 2] << 8) | bytes[offset + 3];
      const end = offset + 12 + length;
      if (!Number.isSafeInteger(end) || end > bytes.length) break;
      const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
      offset = end;
      if (type === 'IEND') {
        const frame = bytes.subarray(start, end);
        if (isCompletePng(frame)) last = frame;
        cursor = end;
        break;
      }
    }
    if (cursor <= start) cursor = start + signature.length;
  }
  return last;
}

/**
 * A deliberately small ADB host adapter for @joyally/agent-phone.
 * It owns transport details and snapshot ref storage. It does not choose tasks,
 * infer business success, or bypass the Phone Agent lease.
 */
export function createAdbPhoneProvider(options = {}) {
  const adbPath = options.adbPath?.trim() || 'adb';
  const deviceId = options.deviceId?.trim();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!deviceId || !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120_000)
    throw new Error('ADB Phone Provider requires a deviceId and a valid timeoutMs.');
  if (options.inputText !== undefined && typeof options.inputText !== 'function')
    throw new Error('ADB Phone Provider inputText must be a function when provided.');
  if (options.decodeScreenrecordFrame !== undefined && typeof options.decodeScreenrecordFrame !== 'function')
    throw new Error('ADB Phone Provider decodeScreenrecordFrame must be a function when provided.');

  const runAdb = options.runAdb || ((args, { binary = false } = {}) => exec(adbPath, ['-s', deviceId, ...args], {
    encoding: binary ? 'buffer' : 'utf8',
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    killSignal: 'SIGKILL',
  }));
  let current;
  let screenSize;
  const screenrecordFallback = options.screenrecordFallback === true;
  const screenrecordFirst = options.screenrecordFirst === true;
  const screencapBase64First = options.screencapBase64First === true;
  const screencapFirst = options.screencapFirst === true;
  const ffmpegPath = options.ffmpegPath?.trim() || 'ffmpeg';

  async function command(args, context, options = {}) {
    assertLease(context, deviceId);
    const result = await runAdb(args, options);
    context.signal?.throwIfAborted();
    return result;
  }

  async function binaryCommand(args, context, isComplete) {
    assertLease(context, deviceId);
    try {
      const result = await runAdb(args, { binary: true });
      context.signal?.throwIfAborted();
      return result;
    } catch (error) {
      // A Redmi USB session can close the ADB process after writing a complete
      // PNG. Keep the verified stdout and let the caller decide whether it is
      // safe to accept. Other command failures still propagate unchanged.
      const stdout = error?.stdout;
      if (stdout !== undefined && isComplete(stdout)) return { stdout };
      if (isDeviceUnavailableError(error)) throw deviceUnavailableError(error, 'binary transfer');
      throw error;
    }
  }

  async function probeDeviceState(context) {
    assertLease(context, deviceId);
    try {
      const result = await runAdb(['get-state']);
      const state = outputText(result.stdout).trim().toLowerCase();
      if (state === 'device') return true;
      if (state === 'offline' || state === 'unauthorized') return false;
      if (!state) return undefined;
      return false;
    } catch (error) {
      if (isDeviceUnavailableError(error) || error?.code === 1) return false;
      return undefined;
    }
  }

  async function readScreenrecordFrame(context) {
    const result = await binaryCommand([
      'exec-out', 'screenrecord', '--time-limit', String(SCREENRECORD_TIME_LIMIT_SECONDS),
      '--output-format', 'h264', '-',
    ], context, value => Buffer.from(value).length > 0);
    const h264 = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout);
    const png = options.decodeScreenrecordFrame
      ? await options.decodeScreenrecordFrame(h264)
      : await decodeH264Frame(h264, ffmpegPath);
    if (!isCompletePng(png)) throw new Error('Screenrecord fallback produced an invalid PNG screenshot.');
    return { mimeType: 'image/png', dataBase64: png.toString('base64') };
  }

  async function dumpHierarchy(context) {
    let lastError;
    for (let attempt = 1; attempt <= UI_DUMP_ATTEMPTS; attempt += 1) {
      try {
        await command(['shell', 'uiautomator', 'dump', UI_DUMP_PATH], context);
        return;
      } catch (error) {
        lastError = error;
        if (attempt === UI_DUMP_ATTEMPTS) throw error;
        context.signal?.throwIfAborted();
        await new Promise(resolve => setTimeout(resolve, UI_DUMP_RETRY_DELAY_MS));
      }
    }
    throw lastError;
  }

  function currentRef(input, context) {
    assertLease(context, deviceId);
    if (!current || input.snapshotToken !== current.token)
      throw new Error('Phone snapshot is stale; take a new snapshot.');
    const ref = current.refs.get(input.ref);
    if (!ref) throw new Error('Phone snapshot ref is unknown; take a new snapshot.');
    return ref;
  }

  function invalidate() {
    current = undefined;
  }

  async function getScreenSize(context) {
    if (!screenSize) {
      const result = await command(['shell', 'wm', 'size'], context);
      screenSize = parseScreenSize(outputText(result.stdout));
    }
    return { ...screenSize };
  }

  async function tapAt(input, context) {
    if (!Number.isFinite(input?.x) || !Number.isFinite(input?.y) || input.x < 0 || input.y < 0)
      throw new Error('ADB coordinate tap requires non-negative finite coordinates.');
    await command(['shell', 'input', 'tap', String(Math.round(input.x)), String(Math.round(input.y))], context);
    invalidate();
  }

  async function typeAt(input, context) {
    if (typeof input?.text !== 'string' || !input.text) throw new Error('ADB coordinate input requires text.');
    if (Number.isFinite(input.x) && Number.isFinite(input.y))
      await tapAt(input, context);
    if (input.replace === true) {
      await command(['shell', 'input', 'keyevent', '123'], context);
      await command(['shell', 'input', 'keyevent', '--longpress', '67'], context);
    }
    await typeText(input.text, context);
    invalidate();
  }

  async function swipeAt(input, context) {
    const values = ['startX', 'startY', 'endX', 'endY'].map(key => input?.[key]);
    if (values.some(value => !Number.isFinite(value) || value < 0))
      throw new Error('ADB coordinate swipe requires non-negative finite coordinates.');
    await command(['shell', 'input', 'swipe', ...values.map(value => String(Math.round(value))),
      String(Math.max(100, Math.round(input.durationMs ?? 300)))], context);
    invalidate();
  }

  async function typeText(text, context) {
    if (containsNonAscii(text)) {
      if (!options.inputText)
        throw new Error('ADB input text supports ASCII only on this device; configure the host inputText transport for Unicode.');
      await options.inputText(text, context);
      return;
    }
    await command(['shell', 'input', 'text', encodeAndroidText(text)], context);
  }

  return Object.freeze({
    id: `adb:${deviceId}`,
    async openApp(input, context) {
      if (!/^[-A-Za-z0-9_.]+$/.test(input?.appId ?? '')) throw new Error('Phone appId is invalid.');
      const resolved = await command(['shell', 'cmd', 'package', 'resolve-activity', '--brief', input.appId], context);
      const component = outputText(resolved.stdout).trim().split(/\r?\n/).filter(Boolean).at(-1);
      if (!component || !component.includes('/') || /No activity found/i.test(component))
        throw new Error('ADB could not resolve the app launcher activity.');
      await command(['shell', 'am', 'start', '-W', '-n', component], context);
      invalidate();
      return { success: true, appId: input.appId };
    },
    async snapshot(_input, context) {
      await dumpHierarchy(context);
      // `exec-out` already executes the remaining arguments directly on the
      // device. Adding a second `shell` token makes Android try to execute a
      // command literally named `shell`, which fails on real ADB devices.
      const result = await command(['exec-out', 'cat', UI_DUMP_PATH], context, { binary: true });
      const xml = outputText(result.stdout).trim();
      if (!xml.startsWith('<?xml') && !xml.startsWith('<hierarchy')) throw new Error('ADB returned an invalid UI hierarchy.');
      const decorated = decorateHierarchy(xml);
      const token = randomUUID();
      current = { token, refs: decorated.refs };
      return { token, hierarchy: decorated.hierarchy };
    },
    async tap(input, context) {
      const ref = currentRef(input, context);
      const x = Math.round((ref.bounds.left + ref.bounds.right) / 2);
      const y = Math.round((ref.bounds.top + ref.bounds.bottom) / 2);
      await command(['shell', 'input', 'tap', String(x), String(y)], context);
      invalidate();
      return { success: true };
    },
    async type(input, context) {
      const ref = currentRef(input, context);
      if (!ref.editable) throw new Error('Phone snapshot ref is not an editable field.');
      if (typeof input.text !== 'string' || !input.text) throw new Error('Phone text is required.');
      if (input.clear === true) {
        await command(['shell', 'input', 'keyevent', '123'], context);
        await command(['shell', 'input', 'keyevent', '--longpress', '67'], context);
      }
      await typeText(input.text, context);
      invalidate();
      return { success: true };
    },
    async swipe(input, context) {
      const direction = input?.direction;
      if (!['up', 'down', 'left', 'right'].includes(direction)) throw new Error('Phone swipe direction is invalid.');
      const { width, height } = await getScreenSize(context);
      const points = {
        up: [width / 2, height * 0.8, width / 2, height * 0.2],
        down: [width / 2, height * 0.2, width / 2, height * 0.8],
        left: [width * 0.8, height / 2, width * 0.2, height / 2],
        right: [width * 0.2, height / 2, width * 0.8, height / 2],
      }[direction];
      await command(['shell', 'input', 'swipe', ...points.map(value => String(Math.round(value))), '300'], context);
      invalidate();
      return { success: true };
    },
    async back(context) {
      await command(['shell', 'input', 'keyevent', '4'], context);
      invalidate();
      return { success: true };
    },
    async screenshot(_input, context) {
      // Some Redmi K70 USB sessions return a truncated PNG from
      // `exec-out screencap -p`. `shell -T` disables the pseudo-terminal while
      // keeping the direct binary stream and returns a complete frame.
      const isPng = value => {
        const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
        return isCompletePng(bytes);
      };
      const readScreenshot = async (args) => {
        const result = await binaryCommand(args, context, isPng);
        const bytes = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout);
        if (!isCompletePng(bytes)) throw new Error('ADB returned an invalid PNG screenshot.');
        return { mimeType: 'image/png', dataBase64: bytes.toString('base64') };
      };
      const readBase64Screenshot = async () => {
        const result = await command(['exec-out', 'sh', '-c', 'screencap -p | base64'], context);
        const encoded = outputText(result.stdout).replace(/\s+/g, '');
        const bytes = Buffer.from(encoded, 'base64');
        if (!isCompletePng(bytes)) throw new Error('ADB returned an invalid Base64 PNG screenshot.');
        return { mimeType: 'image/png', dataBase64: bytes.toString('base64') };
      };
      if (screencapFirst) {
        try {
          return await readScreenshot(['exec-out', 'screencap', '-p']);
        } catch (directError) {
          if (isDeviceUnavailableError(directError))
            throw deviceUnavailableError(directError, 'direct screencap');
          // Continue through the bounded fallback paths when the direct
          // stream returned an incomplete frame but the device is still live.
        }
      }
      if (screenrecordFirst) {
        try {
          return await readScreenrecordFrame(context);
        } catch (screenrecordError) {
          if (isDeviceUnavailableError(screenrecordError))
            throw deviceUnavailableError(screenrecordError, 'screenrecord screenshot');
          // Keep the normal PNG paths as a bounded fallback when a device does
          // not support screenrecord streaming.
        }
      }
      if (screencapBase64First) {
        try {
          return await readBase64Screenshot();
        } catch (base64Error) {
          if (isDeviceUnavailableError(base64Error))
            throw deviceUnavailableError(base64Error, 'Base64 screenshot');
          // Keep the regular PNG paths as a bounded fallback when the device
          // lacks a usable text encoder.
        }
      }
      let fileError;
      try {
        await command(['shell', 'screencap', '-p', SCREENSHOT_PATH], context);
      } catch (error) {
        fileError = error;
      }
      try {
        return await readScreenshot(['exec-out', 'cat', SCREENSHOT_PATH]);
      } catch (fileReadError) {
        // Do not issue another binary screenshot command after the transport
        // has already disappeared. This makes the actual failure observable
        // instead of replacing it with a second "device not found" error.
        if (isDeviceUnavailableError(fileReadError)) throw deviceUnavailableError(fileReadError, 'screenshot file readback');
        if (await probeDeviceState(context) === false)
          throw deviceUnavailableError(fileReadError, 'screenshot file readback');
        // If the device-side file path is unavailable, use the no-PTY stream
        // as a second bounded path. Both paths still require a complete PNG.
        try {
          return await readScreenshot(['shell', '-T', 'screencap', '-p']);
        } catch (directError) {
          if (screenrecordFallback) {
            try {
              return await readScreenrecordFrame(context);
            } catch (screenrecordError) {
              screenrecordError.cause = directError;
              directError.screenrecordError = screenrecordError;
              throw screenrecordError;
            }
          }
          directError.cause = fileReadError;
          if (fileError) directError.deviceFileError = fileError;
          throw directError;
        }
      }
    },
    getScreenSize,
    tapAt,
    typeAt,
    swipeAt,
  });
}

