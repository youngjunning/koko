import { fileURLToPath } from 'node:url';
import next from 'next';
import { demo } from '../../src/server/setup.mjs';
import { startServer } from '../../src/server/index.mjs';

const args = process.argv.slice(2);
const app = next({ dir: fileURLToPath(new URL('.', import.meta.url)), dev: args.includes('--dev') });

try {
  await app.prepare();
  const nextHandler = app.getRequestHandler();
  const handler = (req, res) => {
    void nextHandler(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  };
  const stop = args.includes('--demo') ? await demo(handler) : startServer(process.env, handler);
  function shutdown() {
    stop();
    void app.close();
  }
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
} catch (error) {
  await app.close();
  console.error(error instanceof Error ? error.message : '小可工位启动失败');
  process.exitCode = 1;
}
