import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import WebSocket from 'ws';
import { summarize, validate } from '../src/server/compare.mjs';
import { createHub } from '../src/server/index.mjs';
import { ephemeralTls } from './tls.mjs';

const row = (screen, tree, expected = true) => ({ check: 'meal', expected, screen, tree });
const symbols = (expected, actual) => actual === null ? '?' : expected === actual ? '+' : '-';
test('two channels agree, disagree or lack evidence for either expected boolean', () => {
  for (const expected of [true, false]) {
    for (const screen of [true, false, null]) for (const tree of [true, false, null]) {
      const result = summarize([row(screen, tree, expected)], [symbols(expected, screen), symbols(expected, tree)]);
      const outcome = screen === null || tree !== screen ? 'review' : screen === expected ? 'pass' : 'fail';
      assert.equal(result.decision, outcome);
      assert.equal(result.checks[0].decision, outcome);
    }
  }
  assert.throws(() => summarize([row(true, false)], ['+', '+']), /observations/);
  assert.throws(() => summarize([row(null, true)], ['?', '']), /observations/);
});

test('bad inputs and changes to the task or a settled check cannot pass a review', () => {
  const first = row(true, null);
  for (const input of [[], null, [{}], [first,first], [row('false',true)], [row(null, 0)],
    [row(false, true, null)], [{...first, detail:'extra'}], [{...first, check:' '}]] ) {
    assert.throws(() => validate(input));
  }
  const fixed = { ...row(false,false), check: 'date' };
  const previous = summarize([first, fixed], ['+-', '?-']).checks;
  validate([row(true,true), fixed], previous);
  for (const rows of [[first], [fixed,first], [row(true,true,false),fixed],
    [first,{ ...fixed, screen:true, tree:true }]]) assert.throws(() => validate(rows,previous), /Only observations/);
});

async function cli(t, checks, { review, update, line } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'koko-cli-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input = join(root, 'checks.json');
  const args = ['bin/koko.mjs', 'compare'];
  if (review) args.push('--review');
  if (checks) {
    args.push(input);
    writeFileSync(input, JSON.stringify(checks));
  }
  const child = spawn(process.execPath, args, { env: { PATH: process.env.PATH, TMPDIR: root, TEMP: root, TMP: root,
    KOKO_SERVER: 'invalid', KOKO_ADB_PATH: 'invalid', KOKO_TOKEN_FILE: 'invalid' }, timeout: 15000 });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let out = '', err = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => {
    err += chunk;
    if (!err.includes('run') || child.stdin.writableEnded) return;
    if (update) writeFileSync(input, JSON.stringify(update));
    child.stdin.end(line);
  });
  const [code] = await once(child,'close');
  assert.deepEqual(readdirSync(root), checks ? ['checks.json'] : []);
  return { code, err, results: out.trim() ? out.trim().split('\n').map(line => JSON.parse(line)) : [] };
}

test('CLI starts independent local workers, stops for review and keeps both attempts', async t => {
  const example = await cli(t);
  assert.equal(example.code, 2);
  assert.deepEqual(example.results[0].routes, {screen:'fail', tree:'pass'});
  const first = [row(true,false)];
  for (const [value,code] of [[true,0],[false,1],[null,2]]) {
    const result = await cli(t, first, {review:true, update:[row(value,value)], line:'run\n'});
    assert.equal(result.code,code,result.err);
    const [a,b] = result.results;
    assert.equal(a.task,b.task);
    assert.deepEqual([a.attempt,b.attempt],[1,2]);
    assert.equal(a.decision,'review');
    assert.equal(b.decision,['pass','fail','review'][code]);
  }
  const rejected = await cli(t, first, { review:true, update:[row(false,false,false)], line:'run\n' });
  assert.equal(rejected.code,78);
  assert.equal(rejected.results.length,1);
  for (const line of ['', 'stop\n']) {
    const result = await cli(t,first,{review:true,line});
    assert.equal(result.code,2);
    assert.equal(result.results.length,1);
  }
});

async function local(t, compare = true) {
  const { options } = ephemeralTls(t);
  const secret = () => randomBytes(32).toString('hex');
  const config = { viewerToken:secret(), workers:{ screen: secret() } };
  const hub = createHub({ tls:options, config, compare });
  t.after(hub.close);
  hub.server.listen(0,'127.0.0.1');
  await once(hub.server,'listening');
  const connect = async () => {
    const peer = new WebSocket('wss://127.0.0.1:'+hub.server.address().port+'/worker',{
      ca:options.cert, headers:{ Authorization:'Bearer '+config.workers.screen },
    });
    await once(peer,'open');
    const send = fields => peer.send(JSON.stringify({workerId:'screen',...fields}));
    send({type:'worker.register', workerVersion:'1.0', protocolVersion:'1.0', capacity:0, capabilities:['compare.v1']});
    if (compare) {
      send({type:'worker.heartbeat', timestamp:1, metrics:{cpu:0,memory:0,connectedDevices:0,activeSessions:0}});
      await once(hub.server,'heartbeat');
    }
    return {peer,send};
  };
  return {hub,connect};
}

test('production status hub rejects comparison registrations', {timeout:5000}, async t => {
  const {hub,connect} = await local(t,false);
  const {peer} = await connect();
  await once(peer,'close');
  assert.equal(hub.check,undefined);
  assert.equal(hub.snapshot()[0].status,'offline');
});

test('a job belongs to one connection, cannot overlap or be retried on replacement', {timeout:8000}, async t => {
  const {hub,connect} = await local(t);
  const rows = [[true,true]];
  await assert.rejects(hub.check('screen',rows),/unavailable/);
  const {peer} = await connect();
  const old = assert.rejects(hub.check('screen',rows),/interrupted/);
  await once(peer,'message');
  await assert.rejects(hub.check('screen',rows),/assigned/);
  const replacement = await connect();
  await old;
  const next = hub.check('screen',rows);
  const request = JSON.parse((await once(replacement.peer,'message'))[0]);
  assert.deepEqual(request.rows,rows);
  replacement.send({type:'compare.result',requestId:request.requestId,result:'+'});
  assert.equal(await next,'+');
  await assert.rejects(hub.check('screen',Array(800).fill(rows[0])),/limit/);
  const invalid = assert.rejects(hub.check('screen',rows),/invalid receipt/);
  await once(replacement.peer,'message');
  replacement.send({type:'compare.result',requestId:request.requestId,result:'+'});
  await invalid;
  await connect();
  await assert.rejects(hub.check('screen',rows,30),/interrupted/);
});
