import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ClaudeBackend, V2Backend, claudeUUID, idleFailure, v2UsageLimit, transcriptLimit } from './backends.ts';
import type { Transcript } from './backends.ts';
import { Runner } from './runtime.ts';
import type { Run } from './runtime.ts';
import { parseStartArgs } from './start.ts';
import { decide, noticeCandidates, stepOf } from './decide.ts';
import { cli } from './cli.ts';

const directory = '/repo/issue-1';
const name = 'ses_orch_1';
const model = { providerID: 'anthropic', id: 'sonnet', variant: 'high' };
const user = (id: string, extra = '') => ({ type: 'user', timestamp: '2026-11-07T00:00:00Z', message: { content: `orch-msg: ${id}\n${extra}` } });
const assistant = (text: string) => ({ type: 'assistant', uuid: 'question-uuid', message: { content: [{ type: 'text', text }] } });
function fixture() {
  const transcripts = new Map<string, Transcript>();
  const units = new Set<string>();
  const stuck = new Set<string>();
  const calls: { file: string; args: string[]; cwd?: string }[] = [];
  const v2: any[] = [];
  const body = '```complexity-tier\ntier: T2\nbecause: test\n```';
  const run: Run = async (file, args, cwd) => {
    calls.push({ file, args, cwd });
    if (file === 'systemctl') {
      if (args[1] === 'stop') { if (!stuck.has(args.at(-1)!)) units.delete(args.at(-1)!); return ''; }
      if (args[1] === 'show') return units.has(args.at(-1)!) ? 'deactivating\n' : 'inactive\n';
      if (units.has(args.at(-1)!)) return 'active\n';
      throw Object.assign(new Error('inactive'), { stdout: 'inactive\n', code: 3 });
    }
    if (args[0] === '--version') return 'test version';
    if (file === 'systemd-run') {
      const unit = args[args.indexOf('--unit') + 1];
      if (units.has(unit)) throw new Error('unit already exists');
      units.add(unit);
      return '';
    }
    if (file === 'git') {
      if (args[0] === 'remote') return 'https://github.com/chetwerikoff/orch.git\n';
      if (args[0] === 'worktree') return `worktree ${directory}\nHEAD abc\nbranch refs/heads/orch/1\n`;
      if (args[0] === 'show') return 'abc 1794009600';
    }
    if (file === 'opencode2') {
      const op = args[1];
      if (op === 'session.list') return JSON.stringify({ data: v2, cursor: {} });
      if (op === 'session.create') { v2.push(JSON.parse(args[args.indexOf('--data') + 1])); return '{}'; }
      if (op === 'session.switchModel') return '';
      if (op === 'session.message.get') throw Object.assign(new Error('missing'), { stdout: '{"_tag":"MessageNotFoundError"}' });
      if (op === 'session.inbox.list') return '{"data":[]}';
      if (op === 'session.prompt') return '{}';
      if (op === 'session.get') return JSON.stringify({ data: { id: name, time: { created: 1, idle: 2 } } });
      if (op === 'session.form.list' || op === 'session.permission.list') return '{"data":[]}';
    }
    if (file === 'gh') {
      const path = args[args.indexOf('--method') + 2];
      if (path === 'repos/chetwerikoff/orch/issues/1') return JSON.stringify({ state: 'open', body, labels: [] });
      if (path.includes('/pulls?')) return '[]';
      if (path.endsWith('/labels')) return '[]';
      if (path.endsWith('/comments')) return JSON.stringify({});
    }
    if (file === '/orca-cli') {
      if (args[0] === 'worktree') return '{"ok":true,"result":{"worktree":{"id":"native","identity":{"key":"exact-native-identity"}}}}';
      if (args[0] === 'terminal') return '{"ok":true}';
    }
    throw new Error(`Unexpected ${file} ${args.join(' ')}`);
  };
  const read = async (path: string) => transcripts.get(path);
  const backend = (n = name) => new ClaudeBackend(n, 'orch', directory, run, read, '/home/test');
  const runtime = (env: Record<string, string | undefined> = {}) => {
    const runner = new Runner(directory, { HOME: '/home/test', ORCA_CLI_COMMAND: '/orca-cli', ORCH_WORKER_MODEL: 'anthropic/sonnet#high', ...env }, run, () => {}, read);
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
    runner.listViewers = async () => []; // never the host's processes
    return runner;
  };
  const save = (entries: any[], n = name, mtime = 12345) => transcripts.set(backend(n).path, { entries, mtime });
  return { transcripts, units, stuck, calls, v2, backend, runtime, save };
}

test('Claude uses a fixed UUIDv5 and encodes every nonalphanumeric worktree character', () => {
  assert.equal(claudeUUID(name), 'f45e3966-49d1-52e9-a9da-7a8f3efec350');
  assert.notEqual(claudeUUID(name), claudeUUID(`${name}_2`));
  const b = new ClaudeBackend(name, 'orch', '/repo/a.b_c d', async () => '', async () => undefined, '/home/test');
  assert.equal(b.path, `/home/test/.claude/projects/-repo-a-b-c-d/${claudeUUID(name)}.jsonl`);
});

test('Claude first delivery uses session-id, literal prompt argv and transient-unit safeguards', async () => {
  const f = fixture(), b = f.backend();
  await b.create(model);
  await b.prompt('start', 'literal $HOME and ${X}');
  const call = f.calls.find(c => c.file === 'systemd-run')!;
  assert.deepEqual(call.args, ['--user', '--unit', b.unit, '--collect', '--expand-environment=no', '--setenv=PATH', '--working-directory', directory,
    'claude', '-p', '--session-id', b.uuid, '--model', 'sonnet', '--effort', 'high', '--permission-mode', 'bypassPermissions', '--output-format', 'stream-json', '--verbose',
    'orch-msg: start\norch-worker-model: anthropic/sonnet#high\nWhen you need an answer, end your turn with a line orch-ask: <question>. Write this line only when you need an answer; otherwise omit it.\nliteral $HOME and ${X}']);
  assert.equal(call.cwd, directory);
  assert.equal((await b.state()).active, true);
  await assert.rejects(b.prompt('second', 'do not queue'), /is active/);
  assert.equal(f.calls.filter(c => c.file === 'systemd-run').length, 1);
});

test('fresh Claude backend resumes with persisted model/effort; failed unit permits next run', async () => {
  const f = fixture();
  f.save([user('start', 'orch-worker-model: anthropic/opus#medium')]);
  const b = f.backend(); // no create call or in-memory model
  await b.prompt('next', 'continue');
  let args = f.calls.find(c => c.file === 'systemd-run')!.args;
  assert.ok(args.includes('--resume')); assert.ok(!args.includes('--session-id'));
  assert.equal(args[args.indexOf('--model') + 1], 'opus');
  assert.equal(args[args.indexOf('--effort') + 1], 'medium');
  f.units.delete(b.unit); // failed/collected run
  await b.prompt('after-failure', 'retry');
  assert.equal(f.calls.filter(c => c.file === 'systemd-run').length, 2);
  f.units.clear();
  f.save([user('start', 'orch-worker-model: anthropic/sonnet')]);
  await f.backend().prompt('no-effort', 'continue');
  args = f.calls.filter(c => c.file === 'systemd-run').at(-1)!.args;
  assert.ok(!args.includes('--effort'));
});

test('Claude dedup, smoke-start, mtime and first-user creation ignore metadata and assistant markers', async () => {
  const f = fixture(), b = f.backend();
  f.save([{ type: 'session-owner' }, { type: 'queue-operation' }, user('msg_orch_1_smoke_fix_abc'), assistant('orch-msg: fake')]);
  assert.equal(await b.hasMessage('msg_orch_1_smoke_fix_abc'), true);
  assert.equal(await b.hasMessage('fake'), false);
  assert.equal(await b.smokeStarted(1), false);
  assert.deepEqual(await b.state(), { id: name, active: false, created: Date.parse('2026-11-07T00:00:00Z'), idle: 12345 });
  f.save([user('msg_orch_1_smoke_abc')]);
  assert.equal(await b.smokeStarted(1), true);
  await b.prompt('msg_orch_1_smoke_abc', 'already delivered');
  assert.equal(f.calls.filter(c => c.file === 'systemd-run').length, 0);
  f.save([user('other', 'quoted\norch-msg: fake')]);
  assert.equal(await b.hasMessage('fake'), false);
});

test('shared suffix discovery recovers both runtimes and active Claude without a transcript', async () => {
  const f = fixture();
  f.v2.push({ id: name });
  f.save([user('start', 'orch-worker-model: anthropic/sonnet#high')], `${name}_2`);
  let r = f.runtime();
  assert.deepEqual(await r.discover(1, directory), [`${name}_2`, name]);
  assert.ok(r.backend(name) instanceof V2Backend);
  assert.ok(r.backend(`${name}_2`) instanceof ClaudeBackend);
  await r.say(1, 'reply', 123);
  const delivery = f.calls.find(c => c.file === 'systemd-run')!.args;
  assert.match(delivery.at(-1)!, /^orch-msg: msg_orch_1_say_123\nreply$/);
  assert.equal(delivery[delivery.indexOf('--model') + 1], 'sonnet');
  assert.equal(delivery[delivery.indexOf('--effort') + 1], 'high');
  await assert.rejects(f.runtime().say(1, 'busy', 124), /is active/);
  f.units.add(f.backend(`${name}_3`).unit);
  r = f.runtime();
  assert.deepEqual(await r.discover(1, directory), [`${name}_3`, `${name}_2`, name]);
  assert.equal((await r.backend(`${name}_3`).state()).active, true);
  // V2 still uses its whole list, even beyond a gap in Claude probing.
  f.v2.push({ id: `${name}_7` });
  assert.equal((await f.runtime().discover(1, directory))[0], `${name}_7`);
});

test('inactive Claude orch-ask blocks CI-done and yields asks; active mid-turn line does not', async () => {
  const f = fixture();
  f.save([user('start', 'orch-worker-model: anthropic/sonnet'), assistant('Need input\norch-ask: which option?')]);
  const facts = await f.runtime().localFacts(1, { path: directory, head: 'abc' }, 12346, {}, []);
  facts.pr = { number: 2, head: 'abc', draft: true, merged: false, behind: false, conflict: false };
  facts.ci = 'success';
  assert.deepEqual(facts.requests, [{ id: 'question-uuid', session: name, text: 'orch-ask: which option?' }]);
  const d = decide(facts);
  assert.equal(d.action.kind, 'notify');
  if (d.action.kind === 'notify') {
    assert.match(d.action.id, /_asks_question-uuid$/);
    facts.seen.push(d.action.id);
  }
  assert.equal(decide(facts).action.kind, 'none');
  f.units.add(f.backend().unit);
  assert.deepEqual(await f.backend().pendingRequests(), []);
  const active = await f.runtime().localFacts(1, { path: directory, head: 'abc' }, 12346, {}, []);
  assert.deepEqual(active.requests, []);
  f.units.clear();
  f.save([user('start'), assistant('orch-ask: old?'), user('answer')]);
  assert.deepEqual(await f.backend().pendingRequests(), []);
});

test('inactive Claude orch-ask without a real question is not a pending request', async () => {
  const f = fixture();
  for (const end of ['orch-ask: none', 'orch-ask: None.', 'orch-ask:', 'orch-ask: n/a', 'orch-ask: -']) {
    f.save([user('start', 'orch-worker-model: anthropic/sonnet'), assistant(`Done\n${end}`)]);
    assert.deepEqual(await f.backend().pendingRequests(), [], end);
  }
  f.save([user('start', 'orch-worker-model: anthropic/sonnet'), assistant('Done\norch-ask: Which table?')]);
  assert.equal((await f.backend().pendingRequests()).length, 1);
});

test('V2 paginates completed compactions after the cutoff; Claude counts compact boundaries in the transcript', async () => {
  const pages: number[] = [];
  const api = async (operation: string, params: Record<string, string> = {}) => {
    assert.equal(operation, 'session.message.list');
    assert.equal(params.sessionID, name); assert.equal(params.type, 'compaction');
    pages.push(params.cursor ? 2 : 1);
    if (params.cursor) return { data: [{ id: 'c2', type: 'compaction', status: 'completed', time: { created: 200 } }], cursor: {} };
    return { data: [
      { id: 'old', type: 'compaction', status: 'completed', time: { created: 50 } },
      { id: 'done', type: 'compaction', status: 'completed', time: { created: 120 } },
      { id: 'running', type: 'compaction', status: 'running', time: { created: 130 } },
      { id: 'failed', type: 'compaction', status: 'failed', time: { created: 140 } },
      ...Array.from({ length: 96 }, (_, i) => ({ id: `x${i}`, type: 'compaction', status: 'running', time: { created: 1 } })),
    ], cursor: { next: 'page2' } };
  };
  const v2 = new V2Backend(name, 'orch', directory, api);
  assert.equal(await v2.compactions(120), 2);
  assert.deepEqual(pages, [1, 2]);
  const transcript: Transcript = { entries: [
    { type: 'system', subtype: 'compact_boundary', uuid: 'a', timestamp: new Date(100).toISOString() },
    { type: 'user', isCompactSummary: true, timestamp: new Date(150).toISOString() },
    { type: 'system', subtype: 'compact_boundary', uuid: 'b', timestamp: new Date(200).toISOString() },
    { type: 'system', subtype: 'compact_boundary', uuid: 'c', timestamp: new Date(300).toISOString() },
    { type: 'system', subtype: 'turn_duration', timestamp: new Date(400).toISOString() },
  ], mtime: 1 };
  const claude = new ClaudeBackend(name, 'orch', directory, async () => '', async () => transcript, '/home/test');
  assert.equal(await claude.compactions(150), 2);
  assert.equal(await new ClaudeBackend(name, 'orch', directory, async () => '', async () => undefined, '/home/test').compactions(0), undefined);
});

test('V2 switchModelAfterAttach waits for the TUI variant reset and switches after bounded polls', async () => {
  const operations: string[] = [];
  const waits: number[] = [];
  const maxModel = { providerID: 'openai', id: 'model', variant: 'max' };
  let variant = 'max';
  const api = async (operation: string, params?: Record<string, string>, body?: unknown) => {
    operations.push(operation);
    if (operation === 'session.get') return { data: { id: name, model: { providerID: maxModel.providerID, id: maxModel.id, variant }, time: { created: 1 } } };
    if (operation === 'session.switchModel') {
      assert.equal(params?.sessionID, name);
      assert.deepEqual(body, { model: maxModel });
      return undefined;
    }
    throw new Error(`Unexpected ${operation}`);
  };
  const b = new V2Backend(name, 'orch', directory, api);
  let polls = 0;
  await b.switchModelAfterAttach(maxModel, async ms => {
    waits.push(ms);
    if (++polls === 2) variant = 'default';
  });
  assert.deepEqual(operations, ['session.get', 'session.get', 'session.get', 'session.switchModel']);
  assert.deepEqual(waits, [250, 250]);
  operations.length = 0; waits.length = 0; variant = 'max';
  await b.switchModelAfterAttach(maxModel, async ms => { waits.push(ms); });
  assert.equal(operations.filter(op => op === 'session.get').length, 40);
  assert.equal(waits.length, 39);
  assert.equal(operations.at(-1), 'session.switchModel');
});

test('provider selects backend, Claude preflight and journal terminal; next start shares suffixes', async () => {
  const f = fixture();
  await f.runtime().start(1, parseStartArgs(['1', '--model', 'anthropic/sonnet#high']).model);
  assert.ok(f.calls.some(c => c.file === 'claude' && c.args[0] === '--version'));
  assert.ok(f.calls.some(c => c.file === 'systemd-run' && c.args[0] === '--version'));
  assert.ok(!f.calls.some(c => c.file === 'opencode2' && c.args[0] === '--version'));
  const terminal = f.calls.find(c => c.file === '/orca-cli' && c.args[0] === 'terminal')!;
  assert.ok(terminal.args.some(a => a.startsWith(`journalctl --user -f -n all -o json --all -u ${f.backend().unit} | jq -nrR --unbuffered -f '`) && a.endsWith(`/scripts/runner/claude-log.jq'`)));
  assert.ok(terminal.args.includes('identity:exact-native-identity'));
  assert.ok(!f.calls.some(c => c.file === 'opencode2' && c.args[1] === 'session.switchModel'));
  await f.runtime().start(1, parseStartArgs(['1', '--model', 'other/model']).model, 'test');
  assert.equal(f.v2.at(-1).id, `${name}_2`);
  assert.deepEqual(f.v2.at(-1).model, { providerID: 'other', id: 'model' });
});

test('runner sends no ordinary Claude prompt while active, retries after exit', async () => {
  const f = fixture(), r = f.runtime();
  f.save([user('start', 'orch-worker-model: anthropic/sonnet')]);
  f.units.add(f.backend().unit);
  const facts = await r.localFacts(1, { path: directory, head: 'abc' }, 12346, {}, []);
  const decision = { stage: 'FIXING' as const, action: { kind: 'prompt' as const, id: 'ci', text: 'fix CI' } };
  await r.execute(facts, decision, {}, undefined, directory);
  assert.ok(!f.calls.some(c => c.file === 'systemd-run'));
  f.units.clear();
  await r.execute(facts, decision, {}, undefined, directory);
  assert.equal(f.calls.filter(c => c.file === 'systemd-run').length, 1);
});

test('say --now stops an active Claude unit, then resumes it once with the text', async () => {
  const f = fixture(), unit = f.backend().unit;
  f.save([user('start', 'orch-worker-model: anthropic/sonnet')]);
  f.units.add(unit);
  assert.equal(await cli(['say', '1', '--now', 'push now'], f.runtime()), 0);
  const effects = f.calls.filter(c => c.file === 'systemd-run' || c.args[1] === 'stop');
  assert.deepEqual(effects.map(c => c.file), ['systemctl', 'systemd-run']);
  assert.deepEqual(effects[0].args, ['--user', 'stop', '--no-block', unit]);
  assert.match(effects[1].args.at(-1)!, /^orch-msg: msg_orch_1_say_\d+\npush now$/);
  assert.ok(effects[1].args.includes('--resume'));
});

test('say --now does not stop an inactive Claude unit', async () => {
  const f = fixture();
  f.save([user('start', 'orch-worker-model: anthropic/sonnet')]);
  await f.runtime().say(1, 'reply', 123, undefined, true);
  assert.ok(!f.calls.some(c => c.args[1] === 'stop'));
  assert.equal(f.calls.filter(c => c.file === 'systemd-run').length, 1);
});

test('say --now names the Claude unit on stop timeout and sends nothing', async () => {
  const f = fixture(), unit = f.backend().unit;
  f.save([user('start', 'orch-worker-model: anthropic/sonnet')]);
  f.units.add(unit); f.stuck.add(unit);
  let elapsed = 0;
  await assert.rejects(f.runtime().say(1, 'reply', 123, async ms => { elapsed += ms; }, true), new RegExp(`Timed out.*${unit}`));
  assert.equal(elapsed, 120_000);
  assert.ok(!f.calls.some(c => c.file === 'systemd-run'));
});

test('say --now steers a V2 worker; plain say still queues', async () => {
  const f = fixture();
  f.v2.push({ id: name });
  await f.runtime().say(1, 'plain', 123);
  assert.equal(await cli(['say', '1', '--now', 'urgent'], f.runtime()), 0);
  const bodies = f.calls.filter(c => c.args[1] === 'session.prompt').map(c => JSON.parse(c.args[c.args.indexOf('--data') + 1]));
  assert.deepEqual(bodies.map(b => [b.text, b.delivery]), [['plain', 'queue'], ['urgent', 'steer']]);
  assert.ok(!f.calls.some(c => c.file === 'systemctl' && c.args[1] === 'stop'));
});

test('say orchestrator --now and a --now without text are usage errors', async () => {
  for (const args of [['say', 'orchestrator', '--now', 'x'], ['say', 'orchestrator', '--now'], ['say', '1', '--now']]) {
    const f = fixture(), errors: string[] = [];
    assert.equal(await cli(args, f.runtime(), line => errors.push(line)), 1);
    assert.match(errors[0], /^runner: Usage: /);
    assert.deepEqual(f.calls, []);
  }
});

test('Claude unit transport failures do not authorize prompt delivery', async () => {
  const calls: string[] = [];
  const b = new ClaudeBackend(name, 'orch', directory, async file => {
    calls.push(file);
    throw Object.assign(new Error('user bus unavailable'), { code: 1 });
  }, async () => undefined);
  await b.create(model);
  await assert.rejects(b.prompt('start', 'work'), /user bus unavailable/);
  assert.deepEqual(calls, ['systemctl']);
});

test('start without --model uses ORCH_WORKER_MODEL; an anthropic value selects Claude Code', async () => {
  const f = fixture();
  await f.runtime({ ORCH_WORKER_MODEL: 'anthropic/claude-sonnet-5-5#high' }).start(1);
  const launch = f.calls.find(c => c.file === 'systemd-run' && c.args.includes('claude'))!;
  assert.deepEqual(launch.args.slice(launch.args.indexOf('--model'), launch.args.indexOf('--model') + 4), ['--model', 'claude-sonnet-5-5', '--effort', 'high']);
  assert.ok(!f.calls.some(c => c.file === 'opencode2' && c.args[1] === 'session.create'));
});

test('a Claude transcript ending in the rate_limit API error before metadata entries names the reason and the fallback command', async () => {
  const f = fixture();
  const error = { type: 'assistant', uuid: 'e1', isApiErrorMessage: true, error: 'rate_limit', message: { content: [{ type: 'text', text: "You've hit your weekly limit" }] } };
  const facts = async (entries: any[]) => {
    f.save(entries);
    const r = f.runtime(); r.env.ORCH_WORKER_FALLBACK_MODEL = 'zai-coding-plan/glm-5.4#high';
    const state = await r.localFacts(1, { path: directory, head: 'abc' }, 12346, {}, []);
    return noticeCandidates(state).find(n => n.kind === 'stopped')!.text;
  };
  assert.equal(await facts([user('start'), error, { type: 'cost-state' }, { type: 'last-prompt' }]),
    'ses_orch_1 idle since 12345; failed rate_limit; usage limit: relaunch with start 1 --model \'zai-coding-plan/glm-5.4#high\' --reason "<text>"');
  // The error is only the marker while it is the last assistant/user entry.
  assert.equal(await facts([user('start'), error, user('retry'), { type: 'cost-state' }]), 'ses_orch_1 idle since 12345');
  assert.equal(await facts([user('start'), { ...error, error: 'authentication_failed' }]), 'ses_orch_1 idle since 12345; failed authentication_failed');
});

test('v2UsageLimit counts provider.quota, provider.go-limit and provider.rate-limit, not other provider errors', () => {
  assert.equal(v2UsageLimit('provider.quota'), true);
  assert.equal(v2UsageLimit('provider.go-limit'), true);
  assert.equal(v2UsageLimit('provider.rate-limit'), true);
  assert.equal(v2UsageLimit('provider.invalid-request'), false);
  assert.equal(v2UsageLimit('provider.timeout'), false);
  assert.equal(v2UsageLimit(undefined), false);
});

test('idleFailure treats exhausted provider credits as a usage limit, not other invalid-request messages', () => {
  const message = 'You have insufficient credits to make this request. Please purchase more credits to continue using the service.';
  const idle = (error: any) => ({ id: 'idle_1', type: 'idle', outcome: 'failed', error, time: { created: 1 } });
  assert.deepEqual(idleFailure(idle({ type: 'provider.invalid-request', message })), { reason: 'provider.invalid-request', limit: true });
  assert.equal(idleFailure(idle({ type: 'provider.invalid-request', message: message.toUpperCase() }))?.limit, true);
  assert.deepEqual(idleFailure(idle({ type: 'provider.invalid-request', message: 'another message' })), { reason: 'provider.invalid-request', limit: false });
  assert.equal(idleFailure(idle({ type: 'other.invalid-request', message }))?.limit, false);
  assert.equal(idleFailure(idle({ message }))?.limit, false);
  assert.equal(idleFailure({ type: 'idle', outcome: 'completed', error: { type: 'provider.invalid-request', message } }), undefined);
});

test('Claude step start is the newest runner prompt entry, also when a say is newest', async () => {
  const f = fixture();
  const b = f.backend();
  const at = (id: string, timestamp: string) => ({ ...user(id), timestamp });
  f.save([user('msg_orch_1_start_1', 'orch-worker-model: anthropic/sonnet#high'), at('msg_orch_1_ci_abc', '2026-11-07T01:00:00Z'), assistant('working'),
    { type: 'user', timestamp: '2026-11-07T01:30:00Z', message: { content: [{ type: 'tool_result', content: 'orch-msg: msg_orch_1_base_x' }] } },
    at('msg_orch_1_say_1', '2026-11-07T02:00:00Z')]);
  assert.deepEqual(stepOf('orch', 1, await b.messages()), { prompt: { id: 'msg_orch_1_ci_abc', at: Date.parse('2026-11-07T01:00:00Z') }, others: 1, newest: Date.parse('2026-11-07T02:00:00Z') });
  assert.equal(await b.model(), 'anthropic/sonnet#high');
  const stops: string[][] = [];
  let state = 'active';
  b.run = async (_file, args) => {
    if (args[1] === 'stop') { stops.push(args); state = 'inactive'; }
    return `${state}\n`;
  };
  await b.stop();
  await b.stop();
  assert.deepEqual(stops, [['--user', 'stop', '--no-block', b.unit]]);
});

test('only a Claude usage limit that resets within six hours of its entry is waited for', () => {
  const timestamp = '2026-12-23T00:16:00.000Z', resetsAt = Date.parse('2026-12-23T00:50:00Z') / 1000;
  const entry = { type: 'assistant', uuid: 'lim1', timestamp, isApiErrorMessage: true, error: 'rate_limit', apiErrorStatus: 429,
    apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt, rateLimitType: 'five_hour' } } };
  const of = (...entries: any[]) => transcriptLimit({ entries, mtime: 0 });
  assert.deepEqual(of(entry, { type: 'cost-state' }), { at: resetsAt * 1000, entry: 'lim1' });
  const sixHours = Date.parse(timestamp) / 1000 + 6 * 3600;
  const resetting = (at?: number) => ({ ...entry, apiErrorParams: { rate_limit_info: { resetsAt: at, rateLimitType: 'seven_day' } } });
  assert.ok(of(resetting(sixHours)));
  assert.equal(of(resetting(sixHours + 1)), undefined);
  assert.equal(of(resetting(undefined)), undefined);
  assert.equal(of({ ...entry, error: 'overloaded' }), undefined);
  // A later entry ends the wait; `until` reads the transcript as it stood then.
  const later = { type: 'user', uuid: 'u2', timestamp: '2026-12-23T00:51:00.000Z', message: { content: 'orch-msg: next\nwork' } };
  assert.equal(of(entry, later), undefined);
  assert.ok(transcriptLimit({ entries: [entry, later], mtime: 0 }, Date.parse(timestamp) + 1000));
  assert.equal(transcriptLimit({ entries: [entry, later], mtime: 0 }, Date.parse(timestamp) - 1000), undefined);
});
