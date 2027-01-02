import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const adbPath = process.env.KOKO_ADB_PATH?.trim() || 'adb';
const deviceId = process.env.KOKO_PHONE_DEVICE?.trim() || 'c6fe3708';
const repeat = Number(process.env.KOKO_REDMI_REPEAT?.trim() || 3);
const timeoutMs = Number(process.env.KOKO_REDMI_TIMEOUT_MS?.trim() || 15_000);
const waitMs = Number(process.env.KOKO_REDMI_WAIT_MS?.trim() || 0);
const filePath = '/sdcard/koko-station-redmi-diagnostic.png';

if (!Number.isInteger(repeat) || repeat < 1 || repeat > 20) throw new Error('KOKO_REDMI_REPEAT must be an integer between 1 and 20.');
if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 120_000) throw new Error('KOKO_REDMI_TIMEOUT_MS must be an integer between 1000 and 120000.');
if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 3_600_000) throw new Error('KOKO_REDMI_WAIT_MS must be an integer between 0 and 3600000.');

function bytes(value) {
  if (value === undefined || value === null) return Buffer.alloc(0);
  return Buffer.isBuffer(value) ? value : Buffer.from(value);
}

function text(value) {
  return bytes(value).toString('utf8');
}

function completePng(value) {
  const input = bytes(value);
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (input.length < signature.length || !input.subarray(0, signature.length).equals(signature)) return false;
  let offset = signature.length;
  while (offset + 12 <= input.length) {
    const length = input.readUInt32BE(offset);
    const end = offset + length + 12;
    if (end > input.length) return false;
    const type = input.subarray(offset + 4, offset + 8).toString('ascii');
    if (type === 'IEND') return length === 0 && end === input.length;
    offset = end;
  }
  return false;
}

function pngSize(value) {
  const input = bytes(value);
  if (!completePng(input) || input.length < 24) return undefined;
  return { width: input.readUInt32BE(16), height: input.readUInt32BE(20) };
}

async function run(args, options = {}) {
  const started = Date.now();
  try {
    const result = await execFileAsync(adbPath, ['-s', deviceId, ...args], {
      encoding: options.binary ? 'buffer' : 'utf8',
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
      killSignal: 'SIGKILL',
    });
    return {
      ok: true,
      elapsedMs: Date.now() - started,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  } catch (error) {
    return {
      ok: false,
      elapsedMs: Date.now() - started,
      code: error.code,
      signal: error.signal,
      stdout: error.stdout,
      stderr: error.stderr,
      error: error.message,
    };
  }
}

async function state() {
  const result = await run(['get-state']);
  return {
    state: result.ok ? text(result.stdout).trim() : 'unavailable',
    error: result.ok ? undefined : result.error,
  };
}

async function listedDevice() {
  try {
    const result = await execFileAsync(adbPath, ['devices', '-l'], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1024 * 1024 });
    return result.stdout.split(/\r?\n/).some(line => new RegExp(`^${deviceId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+device(?:\\s|$)`).test(line));
  } catch {
    return false;
  }
}

async function waitForListedDevice() {
  if (waitMs === 0 || await listedDevice()) return { waitedMs: 0, appeared: await listedDevice() };
  const started = Date.now();
  const deadline = started + waitMs;
  while (Date.now() < deadline) {
    if (await listedDevice()) return { waitedMs: Date.now() - started, appeared: true };
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  return { waitedMs: Date.now() - started, appeared: false };
}

async function decodeH264(input) {
  return new Promise((resolve) => {
    const child = spawn(process.env.KOKO_FFMPEG_PATH?.trim() || 'ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-f', 'h264', '-i', 'pipe:0',
      '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.on('data', chunk => stderr.push(chunk));
    child.once('error', error => resolve({ ok: false, error: error.message, stderr: Buffer.concat(stderr).toString('utf8') }));
    child.once('close', code => {
      const png = Buffer.concat(stdout);
      resolve({ ok: code === 0 && completePng(png), code, bytes: png.length, size: pngSize(png), stderr: Buffer.concat(stderr).toString('utf8') });
    });
    child.stdin.end(input);
  });
}

async function capture(method) {
  const started = Date.now();
  const before = await state();
  let result;
  if (method === 'exec-out-screencap') {
    result = await run(['exec-out', 'screencap', '-p'], { binary: true });
  } else if (method === 'device-file-readback') {
    const write = await run(['shell', 'screencap', '-p', filePath]);
    const read = write.ok ? await run(['exec-out', 'cat', filePath], { binary: true }) : write;
    result = { ...read, writeOk: write.ok, writeError: write.ok ? undefined : write.error };
  } else if (method === 'shell-no-pty') {
    result = await run(['shell', '-T', 'screencap', '-p'], { binary: true });
  } else if (method === 'base64-screencap') {
    result = await run(['exec-out', 'sh', '-c', 'screencap -p | base64']);
    if (result.ok) {
      const decoded = Buffer.from(text(result.stdout).replace(/\s+/g, ''), 'base64');
      result = { ...result, encodedBytes: Buffer.byteLength(text(result.stdout)), decoded };
    }
  } else if (method === 'screenrecord-h264') {
    result = await run(['exec-out', 'screenrecord', '--time-limit', '1', '--output-format', 'h264', '-'], { binary: true });
    if (result.ok) result = { ...result, decoded: await decodeH264(bytes(result.stdout)) };
  } else {
    throw new Error(`Unknown diagnostic method: ${method}`);
  }
  const payload = result.decoded ?? result.stdout;
  const frame = method === 'screenrecord-h264' ? result.decoded : payload;
  const frameBytes = method === 'screenrecord-h264' ? frame?.bytes : bytes(frame).length;
  const frameValid = method === 'screenrecord-h264' ? frame?.ok === true : completePng(frame);
  return {
    method,
    elapsedMs: Date.now() - started,
    before,
    commandOk: result.ok,
    exitCode: result.code,
    signal: result.signal,
    frameBytes,
    frameValid,
    frameSize: method === 'screenrecord-h264' ? frame?.size : pngSize(frame),
    encodedBytes: result.encodedBytes,
    writeOk: result.writeOk,
    error: result.ok ? undefined : result.error,
    stderr: text(result.stderr).trim() || frame?.stderr || undefined,
    after: await state(),
  };
}

const methods = ['exec-out-screencap', 'device-file-readback', 'shell-no-pty', 'base64-screencap', 'screenrecord-h264'];
const wait = await waitForListedDevice();
const metadata = {};
for (const [key, args] of Object.entries({
  model: ['shell', 'getprop', 'ro.product.model'],
  android: ['shell', 'getprop', 'ro.build.version.release'],
  build: ['shell', 'getprop', 'ro.build.display.id'],
  screen: ['shell', 'wm', 'size'],
  adbEnabled: ['shell', 'settings', 'get', 'global', 'adb_enabled'],
})) {
  const result = await run(args);
  metadata[key] = result.ok ? text(result.stdout).trim() : { error: result.error };
}

const results = [];
for (let round = 1; round <= repeat; round += 1) {
  for (const method of methods) results.push({ round, ...(await capture(method)) });
}

const report = {
  deviceId,
  repeat,
  timeoutMs,
  waitMs,
  wait,
  metadata,
  initialState: await state(),
  results,
  summary: Object.fromEntries(methods.map(method => {
    const rows = results.filter(row => row.method === method);
    return [method, {
      attempts: rows.length,
      commandSuccesses: rows.filter(row => row.commandOk).length,
      completeFrames: rows.filter(row => row.frameValid).length,
      statesAfter: rows.map(row => row.after.state),
    }];
  })),
};

console.log(JSON.stringify(report, null, 2));
if (!results.some(row => row.frameValid)) process.exitCode = 2;
