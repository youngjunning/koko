#!/usr/bin/env node
import { createRequire } from 'node:module';

const usage = `Usage: koko-browser run --url <https-url> --task <goal> --model <model>
       [--model-url <loopback-ollama-url>] [--allow-origin <origin>]
       [--cdp-url <dedicated-chromium-url> | --engine chrome|firefox --session <name> --binary <path>]
       [--max-steps <1-100>]

The CLI runs the same Mastra Browser Agent exported by @joyally/agent-browser.
Use --cdp-url for the bundled Mastra browser provider. The default uses the separately installed Vercel Labs agent-browser CLI.
Keep model provider credentials in the host environment.`;

function parse(argv) {
  if (argv.includes('--help') || argv.includes('-h')) return { help: true };
  if (argv.shift() !== 'run') throw new Error('Expected the run command.');
  const options = { allowOrigins: [] };
  const keys = { '--url': 'url', '--task': 'task', '--model': 'model', '--model-url': 'modelUrl',
    '--allow-origin': 'allowOrigins', '--engine': 'engine', '--session': 'session',
    '--binary': 'binary', '--cdp-url': 'cdpUrl', '--max-steps': 'maxSteps' };
  while (argv.length) {
    const flag = argv.shift();
    const key = keys[flag];
    if (!key || !argv.length) throw new Error(`Invalid or incomplete option: ${flag}`);
    const value = argv.shift();
    if (key === 'allowOrigins') options.allowOrigins.push(value);
    else options[key] = value;
  }
  for (const key of ['url', 'task', 'model']) if (!options[key]) throw new Error(`Missing --${key}.`);
  if (options.engine && !['chrome', 'firefox'].includes(options.engine)) throw new Error('Unsupported engine.');
  if (options.cdpUrl && (options.engine || options.session || options.binary)) {
    throw new Error('--cdp-url cannot be combined with Vercel CLI options (--engine, --session, --binary).');
  }
  const maxSteps = options.maxSteps === undefined ? 20 : Number(options.maxSteps);
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 100) throw new Error('Invalid --max-steps.');
  options.maxSteps = maxSteps;
  const target = new URL(options.url);
  options.allowOrigins.unshift(target.origin);
  if (options.modelUrl) {
    const endpoint = new URL(options.modelUrl);
    if (endpoint.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname))
      throw new Error('--model-url must use local loopback HTTP.');
  }
  return options;
}

let options;
try { options = parse(process.argv.slice(2)); } catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  console.error(usage);
  process.exit(2);
}
if (options.help) {
  console.log(usage);
} else {
  const require = createRequire(import.meta.url);
  const { createBrowserAgent } = require('@joyally/agent-browser');
  let transport;
  try {
    if (options.cdpUrl) {
      const { createMastraBrowserTransport } = require('@joyally/agent-browser/mastra-browser');
      transport = createMastraBrowserTransport({ allowedOrigins: options.allowOrigins, cdpUrl: options.cdpUrl });
    } else {
      const { createAgentBrowserTransport } = require('@joyally/agent-browser/agent-browser');
      transport = createAgentBrowserTransport({ allowedOrigins: options.allowOrigins,
        engine: options.engine, session: options.session, binary: options.binary });
    }
    await transport.execute('goto', { url: options.url });
    const model = options.modelUrl ? { providerId: 'ollama', modelId: options.model,
      url: options.modelUrl, apiKey: 'ollama', api: 'chat' } : options.model;
    const agent = createBrowserAgent({ model, transport });
    const result = await agent.generate(options.task, { maxSteps: options.maxSteps });
    if (!result.text) throw new Error('Agent finished without a final text response. Inspect the page before retrying.');
    console.log(result.text);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  } finally {
    try { await transport?.close(); } catch (error) {
      console.error(`Failed to close browser session: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  }
}
