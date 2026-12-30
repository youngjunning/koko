#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { startWorker } from '../src/worker.mjs';

function configuration(env) {
  const address = env.KOKO_SERVER?.trim();
  const workerId = env.KOKO_WORKER_ID?.trim();
  if (!address || !workerId) {
    throw new Error('Set KOKO_SERVER and KOKO_WORKER_ID');
  }
  let server;
  try {
    server = new URL(address);
  } catch {
    throw new Error('KOKO_SERVER must be a valid WSS URL');
  }
  if (server.protocol !== 'wss:' || server.username || server.password || server.search || server.hash) {
    throw new Error('KOKO_SERVER must be a WSS URL without credentials or query parameters');
  }

  let credential = env.KOKO_WORKSTATION_TOKEN?.trim();
  if (env.KOKO_TOKEN_FILE) {
    try {
      credential = readFileSync(env.KOKO_TOKEN_FILE, 'utf8').trim();
    } catch {
      throw new Error('Could not read KOKO_TOKEN_FILE');
    }
  }
  if (!credential || !/^[A-Za-z0-9._~+/=-]+$/.test(credential)) {
    throw new Error('Set a Worker bearer credential using KOKO_TOKEN_FILE or KOKO_WORKSTATION_TOKEN');
  }

  return { server, workerId, credential, adbPath: env.KOKO_ADB_PATH?.trim() };
}

function main() {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const args = process.argv.slice(2);
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log('Usage: koko [--help | --version]\n' +
      'Set KOKO_SERVER to your full WSS endpoint and KOKO_WORKER_ID to your workstation ID.\n' +
      'Set KOKO_TOKEN_FILE or KOKO_WORKSTATION_TOKEN to supply the Worker credential.\n' +
      'Optionally set KOKO_ADB_PATH to count connected Android devices.');
    return;
  }
  if (args.length === 1 && args[0] === '--version') {
    console.log(version);
    return;
  }
  if (args.length) throw new Error('Unknown arguments. Run koko --help.');

  const stop = startWorker({ ...configuration(process.env), version }, {
    info: message => console.info(message),
    fail: message => {
      console.error(message);
      process.exitCode = 78;
    },
  });
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 78;
}
