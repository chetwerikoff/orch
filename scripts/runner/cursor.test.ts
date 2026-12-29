import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CursorBackend, promptTime } from './cursor.ts';
import { stepOf, progressWakeText } from './decide.ts';
import type { Transcript } from './backends.ts';
import { Runner } from './runtime.ts';
import type { Run } from './runtime.ts';
import { parseStartArgs } from './start.ts';

const directory = '/tmp/orch-lens-probe/a.b_c';
const name = 'ses_orch_1';
const uuid = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const model = { providerID: 'cursor', id: 'claude-opus-4-8[effort=high]' };
const user = (body: string) => ({ role: 'user', message: { content: [{ type: 'text', text: body }] } });
const initial = (n = name) => user(`orch-msg: start\norch-worker: ${n}\norch-worker-model: cursor/${model.id}\nwork`);
function fixture() {
  const transcripts = new Map<string, Transcript>();
  const calls: { file: string; args: string[]; cwd?: string }[] = [];
  const units = new Set<string>();
  const stuck = new Set<string>();
  const v2: any[] = [];
  const read = async (path: string) => transcripts.get(path);
  const list = async (path: string) => [...transcripts.keys()].filter(p => p.startsWith(path + '/')).map(p => p.slice(path.length + 1).split('/')[0]);
  const run: Run = async (file, args, cwd) => {
    calls.push({ file, args, cwd });
    if (args[0] === '--version') return 'test version';
    if (file === 'cursor-agent' && args[0] === 'create-chat') return uuid + '\n';
    if (file === 'systemctl') {
      if (args[1] === 'stop') { if (!stuck.has(args.at(-1)!)) units.delete(args.at(-1)!); return ''; }
      if (args[1] === 'show') return units.has(args.at(-1)!) ? 'deactivating\n' : 'inactive\n';
      if (units.has(args.at(-1)!)) return 'active\n';
      throw Object.assign(new Error('inactive'), { code: 3 });
    }
    if (file === 'systemd-run') { units.add(args[args.indexOf('--unit') + 1]); return ''; }
    if (file === 'git') {
      if (args[0] === 'remote') return 'https://github.com/chetwerikoff/orch.git\n';
      if (args[0] === 'worktree') return `worktree ${directory}\nHEAD abc\nbranch refs/heads/orch/1\n`;
      if (args[0] === 'show') return 'abc 1794009600';
    }
    if (file === 'opencode2') {
      if (args[1] === 'session.list') return JSON.stringify({ data: v2 });
      if (args[1] === 'session.active') return '{"data":{}}';
      if (args[1] === 'session.create') { v2.push(JSON.parse(args[args.indexOf('--data') + 1])); return '{}'; }
      if (args[1] === 'session.message.get') throw Object.assign(new Error('missing'), { stdout: '{"_tag":"MessageNotFoundError"}' });
      if (args[1] === 'session.inbox.list') return '{"data":[]}';
      if (args[1] === 'session.prompt') return '{}';
      if (args[1] === 'session.switchModel') return '';
    }
    if (file === 'gh') {
      const path = args[args.indexOf('--method') + 2];
      if (path.endsWith('/issues/1')) return JSON.stringify({ state: 'open', body: '```complexity-tier\ntier: T2\nbecause: test\n```', labels: [] });
      if (path.includes('/pulls?') || path.endsWith('/labels')) return '[]';
      if (path.endsWith('/comments')) return JSON.stringify({});
    }
    if (file === '/orca-cli') {
      if (args[0] === 'worktree') return '{"ok":true,"result":{"worktree":{"id":"native","identity":{"key":"exact"}}}}';
      if (args[0] === 'terminal') return '{"ok":true}';
    }
    throw new Error(`Unexpected ${file} ${args.join(' ')}`);
  };
  const backend = (n = name) => new CursorBackend(n, 'orch', directory, run, read, '/home/test', list);
  const save = (id = uuid, entries = [initial()]) => transcripts.set(`${backend().project}/${id}/${id}.jsonl`, { entries, mtime: 12345, birthtime: 1000 });
  const runtime = () => {
    const runner = new Runner(directory, { HOME: '/home/test', ORCA_CLI_COMMAND: '/orca-cli', ORCH_WORKER_MODEL: `cursor/${model.id}` }, run, () => {}, read, list);
    runner.probeService = async () => true;
    runner.serviceGeneration = async () => 'none';
    runner.v2Api = async (operation, params = {}, body) => {
      const args = ['api', operation];
      for (const [k, v] of Object.entries(params)) args.push('--param', `${k}=${v}`);
      if (body !== undefined) args.push('--data', JSON.stringify(body));
      const output = await runner.run('opencode2', args, runner.cwd);
      return output.trim() ? JSON.parse(output) : undefined;
    };
    runner.v2ReviewRun = async (value, input, cwd, session, file, prompt) => {
      const args = ['run', '--session', session, '-m', value];
      if (file !== undefined) args.push('--file', file);
      args.push(prompt);
      return runner.run('opencode2', args, cwd);
    };
    return runner;
  };
  return { backend, save, runtime, calls, units, stuck, v2 };
}

test('Cursor model selection, variant rejection, create-chat and journal terminal', async () => {
  assert.deepEqual(parseStartArgs(['1', '--model', `cursor/${model.id}`]).model, model);
  assert.throws(() => parseStartArgs(['1', '--model', 'cursor/opus#high']), /do not accept/);
  const f = fixture();
  const r = f.runtime();
  await r.start(1, model);
  assert.ok(r.backend(name) instanceof CursorBackend);
  assert.ok(f.calls.some(c => c.file === 'cursor-agent' && c.args[0] === '--version'));
  assert.deepEqual(f.calls.find(c => c.file === 'cursor-agent' && c.args[0] === 'create-chat'), { file: 'cursor-agent', args: ['create-chat'], cwd: directory });
  assert.ok(f.calls.some(c => c.file === '/orca-cli' && c.args.includes(`journalctl --user -f -u orch-cursor-${uuid}`)));
  assert.ok(!f.calls.some(c => c.file === 'opencode2' && c.args[1] === 'session.switchModel'));
  const delivery = f.calls.find(c => c.file === 'systemd-run' && c.args[0] === '--user')!;
  assert.deepEqual(delivery.args.slice(0, -1), ['--user', '--collect', '--unit', `orch-cursor-${uuid}`, '--expand-environment=no', '--setenv=PATH', '--working-directory', directory,
    'cursor-agent', '-p', '--resume', uuid, '--model', model.id, '--force', '--trust', '--output-format', 'text']);
  assert.match(delivery.args.at(-1)!, /^orch-msg: msg_orch_1_start_1\norch-worker: ses_orch_1\norch-worker-model: cursor\//);
  assert.equal(delivery.cwd, directory);
});

test('Cursor discovers only first-user markers among chats in encoded project', async () => {
  const f = fixture();
  assert.equal(f.backend().project, '/home/test/.cursor/projects/tmp-orch-lens-probe-a-b-c/agent-transcripts');
  assert.deepEqual(await f.runtime().discover(1, directory), []);
  f.save(other, [user('unmarked'), initial()]);
  assert.deepEqual(await f.runtime().discover(1, directory), []);
  f.save();
  const b = f.backend();
  assert.equal((await b.chat())?.id, uuid);
  assert.deepEqual(await b.state(), { id: name, active: false, created: 1000, idle: 12345 });
  assert.deepEqual(await b.pendingRequests(), []);
  await b.prompt('next', 'literal $HOME ${X}');
  const args = f.calls.find(c => c.file === 'systemd-run')!.args;
  assert.equal(args[args.indexOf('--model') + 1], model.id);
  assert.equal(args.at(-1), 'orch-msg: next\nliteral $HOME ${X}');
  await assert.rejects(b.prompt('busy', 'wait'), /is active/);
  f.units.clear();
  await b.prompt('after-failure', 'retry');
  assert.equal(f.calls.filter(c => c.file === 'systemd-run').length, 2);
});

test('Cursor dedup and smoke history read user first lines only', async () => {
  const f = fixture();
  f.save(uuid, [initial(), user('orch-msg: msg_orch_1_smoke_fix_abc\nfix'), { role: 'assistant', message: { content: 'orch-msg: fake' } }, user('quote\norch-msg: fake')]);
  const b = f.backend();
  assert.equal(await b.hasMessage('fake'), false);
  assert.equal(await b.hasMessage('msg_orch_1_smoke_fix_abc'), true);
  assert.equal(await b.smokeStarted(1), false);
  await b.prompt('msg_orch_1_smoke_fix_abc', 'duplicate');
  assert.ok(!f.calls.some(c => c.file === 'systemd-run'));
  f.save(uuid, [initial(), user('orch-msg: msg_orch_1_smoke_abc\nsmoke')]);
  assert.equal(await b.smokeStarted(1), true);
});

test('Cursor timestamp/user_query transcript wrappers preserve dedup and smoke history', async () => {
  // cursor-agent 2026.10.22 print-mode transcript shape observed in Issue #17 smoke.
  const wrapped = (body: string) => user(`<timestamp>Saturday, Nov 7, 2026, 12:15 PM (UTC+7)</timestamp>\n<user_query>\n${body}\n</user_query>`);
  const start = wrapped(`orch-msg: msg_orch_1_start_1\norch-worker: ${name}\norch-worker-model: cursor/${model.id}\nwork`);
  const f = fixture();
  f.save(uuid, [start, wrapped('orch-msg: msg_orch_1_smoke_fix_abc\nfix'),
    wrapped('quoted marker\norch-msg: fake'),
    { role: 'assistant', message: wrapped('orch-msg: assistant-only').message }]);
  const b = f.backend();
  assert.equal((await b.chat())?.id, uuid);
  assert.equal(await b.hasMessage('msg_orch_1_start_1'), true);
  assert.equal(await b.hasMessage('msg_orch_1_smoke_fix_abc'), true);
  assert.equal(await b.hasMessage('fake'), false);
  assert.equal(await b.hasMessage('assistant-only'), false);
  assert.equal(await b.smokeStarted(1), false);
  await b.prompt('msg_orch_1_start_1', 'do not redeliver');
  assert.ok(!f.calls.some(c => c.file === 'systemd-run'));
  f.save(uuid, [start, wrapped('orch-msg: msg_orch_1_smoke_abc\nsmoke')]);
  assert.equal(await b.smokeStarted(1), true);
  await b.prompt('msg_orch_1_smoke_abc', 'do not redeliver smoke');
  assert.ok(!f.calls.some(c => c.file === 'systemd-run'));
});

test('duplicate Cursor identities fail every backend operation and discovery with chat IDs', async () => {
  const f = fixture();
  f.save(); f.save(other);
  const b = f.backend();
  for (const operation of [() => b.create(model), () => b.prompt('next', 'work'), () => b.state(), () => b.pendingRequests(), () => b.hasMessage('start'), () => b.smokeStarted(1), () => f.runtime().discover(1, directory)]) {
    await assert.rejects(operation(), error => error instanceof Error && error.message.includes(uuid) && error.message.includes(other));
  }
});

test('latest suffix and allocation are shared between Cursor and V2, even past gaps', async () => {
  const f = fixture();
  f.v2.push({ id: name });
  f.save(uuid, [initial(`${name}_3`)]);
  const r = f.runtime();
  assert.deepEqual(await r.discover(1, directory), [`${name}_3`, name]);
  await r.say(1, 'answer', 123);
  assert.equal(f.calls.find(c => c.file === 'systemd-run')!.args.at(-1), 'orch-msg: msg_orch_1_say_123\nanswer');
  await f.runtime().start(1, { providerID: 'openai', id: 'model' }, 'test');
  assert.equal(f.v2.at(-1).id, `${name}_4`);
  f.v2.push({ id: `${name}_7` });
  assert.equal((await f.runtime().discover(1, directory))[0], `${name}_7`);
});

test('runner defers ordinary Cursor prompts until the unit exits', async () => {
  const f = fixture(); f.save(); f.units.add(`orch-cursor-${uuid}`);
  const r = f.runtime();
  const facts = await r.localFacts(1, { path: directory, head: 'abc' }, 12346, {}, []);
  assert.equal(facts.compactions, undefined);
  assert.equal(await f.backend().compactions(0), undefined);
  assert.match(progressWakeText(facts, { stage: 'FIXING', cli: 'runner' }), /compactions since last commit unknown/);
  const decision = { stage: 'FIXING' as const, action: { kind: 'prompt' as const, id: 'ci', text: 'fix CI' } };
  await r.execute(facts, decision, {}, undefined, directory);
  assert.ok(!f.calls.some(c => c.file === 'systemd-run'));
  f.units.clear();
  await r.execute(facts, decision, {}, undefined, directory);
  assert.equal(f.calls.filter(c => c.file === 'systemd-run').length, 1);
});

test('say --now stops an active Cursor unit, then resumes it once with the text', async () => {
  const f = fixture(), unit = `orch-cursor-${uuid}`; f.save(); f.units.add(unit);
  await f.runtime().say(1, 'push now', 123, undefined, true);
  const effects = f.calls.filter(c => c.file === 'systemd-run' || c.args[1] === 'stop');
  assert.deepEqual(effects.map(c => c.file), ['systemctl', 'systemd-run']);
  assert.deepEqual(effects[0].args, ['--user', 'stop', '--no-block', unit]);
  assert.equal(effects[1].args.at(-1), 'orch-msg: msg_orch_1_say_123\npush now');
});

test('start stops exactly the unit of an active Cursor worker before creating the next', async () => {
  const f = fixture(), unit = `orch-cursor-${uuid}`; f.save(); f.units.add(unit);
  await f.runtime().start(1, { providerID: 'openai', id: 'model' }, 'test');
  const stops = f.calls.filter(c => c.args[1] === 'stop');
  assert.deepEqual(stops.map(c => c.args), [['--user', 'stop', '--no-block', unit]]);
  assert.ok(f.calls.indexOf(stops[0]) < f.calls.findIndex(c => c.args[1] === 'session.create'));
});

test('say --now does not stop an inactive Cursor unit', async () => {
  const f = fixture(); f.save();
  await f.runtime().say(1, 'reply', 123, undefined, true);
  assert.ok(!f.calls.some(c => c.args[1] === 'stop'));
  assert.equal(f.calls.filter(c => c.file === 'systemd-run').length, 1);
});

test('say --now names the Cursor unit on stop timeout and sends nothing', async () => {
  const f = fixture(), unit = `orch-cursor-${uuid}`; f.save(); f.units.add(unit); f.stuck.add(unit);
  await assert.rejects(f.runtime().say(1, 'reply', 123, async () => {}, true), new RegExp(`Timed out.*${unit}`));
  assert.ok(!f.calls.some(c => c.file === 'systemd-run'));
});

test('Cursor user-bus failures never authorize a writer', async () => {
  const f = fixture(); f.save();
  const b = f.backend();
  b.run = async () => { throw Object.assign(new Error('bus unavailable'), { code: 1 }); };
  await assert.rejects(b.prompt('next', 'work'), /bus unavailable/);
});

test('Cursor step start applies the prompt UTC offset; a prompt without a timestamp is unknown, never a later say', async () => {
  const stamped = (stamp: string, id: string) => user(`<timestamp>Saturday, Nov 7, 2026, ${stamp}</timestamp>\n<user_query>\norch-msg: ${id}\nwork\n</user_query>`);
  assert.equal(promptTime('<timestamp>Saturday, Nov 7, 2026, 12:15 PM (UTC+7)</timestamp>\n'), Date.UTC(2026, 10, 7, 5, 15));
  assert.equal(promptTime('<timestamp>Monday, Jan 4, 2027, 12:05 AM (UTC-3:30)</timestamp>\n'), Date.UTC(2027, 0, 4, 3, 35));
  assert.equal(promptTime('work'), undefined);
  const f = fixture();
  f.save(uuid, [initial(), stamped('1:00 PM (UTC+7)', 'msg_orch_1_ci_abc'), stamped('2:00 PM (UTC+7)', 'msg_orch_1_say_1')]);
  assert.deepEqual(stepOf('orch', 1, await f.backend().messages()), { prompt: { id: 'msg_orch_1_ci_abc', at: Date.UTC(2026, 10, 7, 6) }, others: 1, newest: Date.UTC(2026, 10, 7, 7) });
  assert.equal(await f.backend().model(), `cursor/${model.id}`);
  f.units.add(`orch-cursor-${uuid}`);
  await f.backend().stop(async () => {});
  assert.deepEqual(f.calls.filter(c => c.args[1] === 'stop').map(c => c.args), [['--user', 'stop', '--no-block', `orch-cursor-${uuid}`]]);
  // An untimed step prompt leaves the step start unknown.
  const untimed = user(`orch-msg: msg_orch_1_start_1\norch-worker: ${name}\nwork`);
  f.save(uuid, [untimed, stamped('2:00 PM (UTC+7)', 'msg_orch_1_say_1')]);
  const step = stepOf('orch', 1, await f.backend().messages());
  assert.equal(step.prompt, undefined);
  assert.equal(step.others, 1);
});
