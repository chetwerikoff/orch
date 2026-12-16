import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { spawn } from 'node:child_process';
import { orchestratorChat } from './chat.ts';
import { cli } from './cli.ts';
import { Runner } from './runtime.ts';
import { parseOrigin } from './project.ts';

function fixture(codes: (number | Error | null)[] = []) {
  const runner = new Runner('/operator', { ORCH_ORCHESTRATOR_SESSION: 'orchestrator', ORCH_ORCHESTRATOR_MODEL: 'cursor/test' });
  runner.project = parseOrigin('https://github.com/chetwerikoff/orch.git');
  const backend = runner.cursor('orchestrator', '/operator');
  const transcript = { visible: true };
  backend.list = async () => transcript.visible ? ['exact-chat'] : [];
  backend.read = async () => ({ entries: [{ role: 'user', message: { content: 'orch-worker: orchestrator\norch-worker-model: cursor/test' } }], mtime: 1, birthtime: 1 });
  runner.orchestratorBackend = async () => backend;
  const input = new PassThrough();
  const signals = new EventEmitter();
  const output: string[] = [];
  const children: (EventEmitter & { killed: boolean; kill: () => boolean })[] = [];
  const calls: { file: string; args: string[]; options: any }[] = [];
  const start = ((file: string, args: string[], options: any) => {
    calls.push({ file, args, options });
    const child = Object.assign(new EventEmitter(), { killed: false, kill() {
      this.killed = true;
      queueMicrotask(() => this.emit('close', null));
      return true;
    } });
    children.push(child);
    if (file !== 'journalctl') {
      const code = codes.length ? codes.shift() : 0;
      if (code !== null) queueMicrotask(() => code instanceof Error ? child.emit('error', code) : child.emit('close', code));
    }
    return child;
  }) as typeof spawn;
  const run = (wait?: (ms: number) => Promise<unknown>) => orchestratorChat(runner, input, start, line => output.push(line), signals, wait);
  return { runner, backend, transcript, input, signals, output, children, calls, run };
}

test('fresh orchestrator pane waits for the initial transcript after the unit starts', async () => {
  const f = fixture();
  f.transcript.visible = false;
  const chatID = '11111111-1111-4111-8111-111111111111';
  f.backend.list = async () => f.transcript.visible ? [chatID] : [];
  let unitStarted = false;
  f.backend.run = async (file, args) => {
    if (file === 'cursor-agent') return chatID;
    if (file === 'systemctl') return 'inactive';
    assert.equal(file, 'systemd-run');
    assert.equal(args[args.indexOf('--unit') + 1], `orch-cursor-${chatID}`);
    unitStarted = true;
    return '';
  };
  await f.backend.create({ providerID: 'cursor', id: 'test' });
  await f.backend.prompt('start', 'wait for notices');
  // The unit has started, but a fresh pane cannot inherit its bootstrap ID.
  assert.equal(unitStarted, true);
  const fresh = f.runner.cursor('orchestrator', '/operator');
  fresh.list = f.backend.list;
  fresh.read = f.backend.read;
  assert.equal(fresh.bootstrap, undefined);
  f.runner.orchestratorBackend = async () => fresh;
  const waits: number[] = [];
  const running = f.run(async ms => {
    assert.equal(f.calls.length, 0);
    waits.push(ms);
    if (waits.length === 2) f.transcript.visible = true;
  });
  f.input.end('hello\n');
  await running;
  assert.deepEqual(waits, [2000, 2000]);
  assert.equal(f.calls[0].args.at(-1), `orch-cursor-${chatID}`);
  assert.deepEqual(f.output, ['sent']);
  assert.equal(f.children[0].killed, true);
});

test('orchestrator pane times out when its transcript never appears without starting children', async () => {
  const f = fixture();
  f.transcript.visible = false;
  let elapsed = 0;
  await assert.rejects(f.run(async ms => { elapsed += ms; }), /Timed out waiting 2 minutes.*reopen the pane/);
  assert.equal(elapsed, 120_000);
  assert.equal(f.calls.length, 0);
  assert.equal(f.signals.listenerCount('SIGINT'), 0);
});

test('orchestrator pane does not retry ambiguous transcript identities', async () => {
  const f = fixture();
  f.backend.list = async () => ['exact-chat', 'duplicate'];
  await assert.rejects(f.run(async () => { assert.fail('must not wait on ambiguity'); }), /Ambiguous Cursor worker/);
  assert.equal(f.calls.length, 0);
});

test('orchestrator-chat sends each non-empty line once, skips blanks, follows journal and cleans up on EOF', async () => {
  const f = fixture();
  const running = f.run();
  f.input.end('first\n\n   \nsecond\r\nthird');
  await running;
  assert.deepEqual(f.calls[0], {
    file: 'journalctl', args: ['--user', '-f', '-o', 'cat', '-u', 'orch-cursor-exact-chat'],
    options: { stdio: ['ignore', 'inherit', 'inherit'] },
  });
  assert.deepEqual(f.calls.slice(1).map(c => c.args.slice(1)), [
    ['say', 'orchestrator', 'first'], ['say', 'orchestrator', 'second'], ['say', 'orchestrator', 'third'],
  ]);
  for (const call of f.calls.slice(1)) {
    assert.equal(call.file, process.execPath);
    assert.match(call.args[0], /scripts\/runner\/cli\.ts$/);
    assert.equal(call.options.cwd, '/operator');
    assert.equal(call.options.env, f.runner.env);
    assert.deepEqual(call.options.stdio, ['ignore', 'ignore', 'inherit']);
  }
  assert.deepEqual(f.output, ['sent', 'sent', 'sent']);
  assert.equal(f.children[0].killed, true);
  assert.equal(f.signals.listenerCount('SIGINT'), 0);
});

test('orchestrator-chat reports send errors and continues reading', async () => {
  const f = fixture([1, new Error('spawn failed'), 0]);
  const running = f.run();
  f.input.end('bad exit\nbad spawn\ngood\n');
  await running;
  assert.deepEqual(f.output, ['send failed (exit 1)', 'spawn failed', 'sent']);
  assert.equal(f.children[0].killed, true);
});

test('orchestrator-chat Ctrl-C stops journal and pending send without sending queued lines', async () => {
  const f = fixture([null]);
  const running = f.run();
  f.input.write('first\nsecond\n');
  // Let the input iterator start its first send, then emulate Ctrl-C.
  await new Promise(resolve => setImmediate(resolve));
  f.signals.emit('SIGINT');
  await running;
  assert.equal(f.children.length, 2);
  assert.equal(f.children[0].killed, true);
  assert.equal(f.children[1].killed, true);
  assert.deepEqual(f.output, []);
  assert.equal(f.signals.listenerCount('SIGINT'), 0);
});

test('CLI usage lists both new forms and rejects extra chat arguments', async () => {
  for (const argv of [[], ['orchestrator-chat', 'extra']]) {
    const output: string[] = [];
    assert.equal(await cli(argv, new Runner('/repo', {}), line => output.push(line)), 1);
    assert.match(output.join('\n'), /orchestrator-chat/);
    assert.match(output.join('\n'), /say orchestrator "<text>"/);
  }
});
