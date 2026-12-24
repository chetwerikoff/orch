import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runner, runCommand } from './runtime.ts';
import type { Run } from './runtime.ts';
import { cli } from './cli.ts';
import { listHolders, mergeRun, runStep } from './merge-run.ts';
import type { MergeIO, MergeTarget } from './merge-run.ts';
import { trainBranchName } from './train.ts';

const now = 30 * 60_000;
const body = '## Goal\nTest\n```complexity-tier\ntier: T2\nbecause: test\n```\n```smoke-test-plan\nnot-applicable: true\nreason: test\n```';
const comment = (text: string) => ({ body: text, user: { login: 'maintainer' }, author_association: 'OWNER' });
const STEPS = 'scripts/orch-merge-steps';
// Logs each call with the version of the file, and fails on request.
const stepsFile = (version: string) => `#!/bin/sh
echo "${version} $*" >> "$STEP_LOG"
if [ "$1" = pre-merge ]; then ls "$2" > "$STEP_LOG.tree"; pwd > "$STEP_LOG.cwd"; fi
if [ -e "$STEP_LOG.fail-$1" ]; then echo "$1 is broken"; exit 3; fi
exit 0
`;

// Real git: a bare origin, the operator checkout and one worktree per Issue. GitHub, Orca, OpenCode
// and systemd are in-memory.
function world(count = 1, { steps = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'orch-merge-test-'));
  const origin = join(root, 'origin.git'), operator = join(root, 'operator'), log = join(root, 'steps.log');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = (cwd: string, file: string, text: string) => { writeFileSync(join(cwd, file), text); git(cwd, 'add', '-A'); git(cwd, 'commit', '-qm', file); return git(cwd, 'rev-parse', 'HEAD'); };
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'clone', '-q', origin, operator);
  git(operator, 'config', 'user.name', 'test'); git(operator, 'config', 'user.email', 'test@example.invalid');
  git(operator, 'checkout', '-q', '-B', 'main');
  mkdirSync(join(operator, 'scripts'));
  if (steps) { writeFileSync(join(operator, STEPS), stepsFile('v1')); chmodSync(join(operator, STEPS), 0o755); }
  const base = commit(operator, 'shared.txt', 'base\n');
  git(operator, 'push', '-q', 'origin', 'main');
  const issues = new Map<number, any>(), prs = new Map<number, any>(), trees = new Map<number, string>();
  for (let n = 1; n <= count; n++) {
    const path = join(root, `issue-${n}`);
    git(operator, 'worktree', 'add', '-q', '-b', `orch/${n}`, path, 'main');
    trees.set(n, path);
    const head = commit(path, `file${n}.txt`, `${n}\n`);
    git(path, 'push', '-q', 'origin', `orch/${n}`);
    issues.set(n, { number: n, state: 'open', body, labels: [{ name: 'orch:active' }] });
    prs.set(n, { number: n + 100, head: { sha: head }, draft: false, merged_at: null, merge_commit_sha: null, state: 'open', mergeable: true, mergeable_state: 'clean' });
  }
  const sessions: any[] = [{ id: 'ses_orchestrator', location: { directory: operator }, time: { created: now } }];
  const prompts = new Map<string, any[]>([['ses_orchestrator', [{ id: 'msg_orch_orchestrator_start' }]]]);
  const live: Record<string, any> = {}, idle = new Map<string, any>();
  const panes = new Map<string, string[]>(), closed: string[] = [], merges: string[] = [], output: string[] = [];
  const units = new Map<string, { description: string; args: string[] }>();
  let openCodeModels: string[] = [];
  const hooks: { mergeRefused?: () => void; beforeMerge?: () => void; kill?: (file: string, args: string[]) => boolean; noMergedAt?: boolean } = {};
  let killed = false;
  const mergeOnOrigin = (n: number, first?: string, text = '') => {
    const head = prs.get(n)!.head.sha, main = first ?? git(origin, 'rev-parse', 'main');
    const tree = git(operator, 'merge-tree', '--write-tree', main, head).split('\n')[0];
    const sha = git(operator, 'commit-tree', tree, '-p', main, '-p', head, '-m', `Merge ${n}`, '-m', text);
    return sha;
  };
  const fail = (tag: string): never => { throw Object.assign(new Error(tag), { stdout: JSON.stringify({ _tag: tag }) }); };
  const run: Run = async (file, args, cwd, input) => {
    if (killed || hooks.kill?.(file, args)) { killed = true; throw new Error('killed'); }
    const json = JSON.stringify;
    if (file === 'git') return runCommand(file, args, cwd, input);
    if (file === 'systemctl') {
      const show = (name: string) => `Id=${name}.service\nDescription=${units.get(name)?.description ?? name}\nActiveState=${units.has(name) ? 'active' : 'inactive'}\n`;
      if (args.at(-1) === 'orch-claude-*') return [...units.keys()].filter(u => u.startsWith('orch-claude-')).map(show).join('\n');
      if (args.includes('--property=Description')) return show(args.at(-1)!);
      if (args[1] === 'show') return units.has(args.at(-1)!) ? 'active\n' : 'inactive\n';
      if (units.has(args.at(-1)!)) return 'active\n';
      throw Object.assign(new Error('inactive'), { stdout: 'inactive\n', code: 3 });
    }
    if (file === 'systemd-run') {
      const unit = args[args.indexOf('--unit') + 1];
      if (units.has(unit)) throw new Error(`Unit ${unit}.service was already loaded or has a fragment file.`);
      units.set(unit, { description: args.includes('--description') ? args[args.indexOf('--description') + 1] : args.join(' '), args });
      return '';
    }
    if (file === 'opencode2') {
      if (args[0] === 'models') return openCodeModels.join('\n');
      const at = (k: string) => args.find(a => a.startsWith(`${k}=`))?.slice(k.length + 1) ?? '';
      const data = args.includes('--data') ? JSON.parse(args.at(-1)!) : undefined, id = at('sessionID');
      switch (args[1]) {
        case 'session.active': return json({ data: live });
        case 'session.list': return json({ data: sessions.filter(s => s.location.directory === at('directory')), cursor: {} });
        case 'session.get': return json({ data: sessions.find(s => s.id === id) ?? fail('SessionNotFoundError') });
        case 'session.create': if (sessions.some(s => s.id === data.id)) throw new Error('duplicate session'); sessions.push({ ...data, time: { created: now } }); return json({ data });
        case 'session.message.get': return prompts.get(id)?.some(m => m.id === at('messageID')) ? json({ data: { id: at('messageID') } }) : fail('MessageNotFoundError');
        case 'session.update': { const s = sessions.find(s => s.id === id); if (s && data?.metadata !== undefined) s.metadata = data.metadata; return ''; }
        case 'session.message.list': return json({ data: at('limit') === '1' && !at('type') && idle.has(id) ? [idle.get(id)] : [], cursor: {} });
        case 'session.prompt': prompts.set(id, [...prompts.get(id) ?? [], data]); if (id !== 'ses_orchestrator') live[id] = { type: 'running' }; return json({ data });
        default: return json({ data: [] });
      }
    }
    if (file === '/orca') {
      const at = (k: string) => args[args.indexOf(k) + 1];
      if (args[0] === '--version') return 'test';
      if (args[1] === 'show') return json({ ok: true, result: { worktree: { id: 'w', identity: { key: 'k' } } } });
      if (args[1] === 'rm') {
        assert.ok(!args.includes('--force') && !args.includes('--delete-branch'));
        git(operator, 'worktree', 'remove', at('--worktree').slice('path:'.length));
        return json({ ok: true, result: {} });
      }
      if (args[1] === 'list') return json({ ok: true, result: { terminals: (panes.get(at('--worktree').slice(5)) ?? []).map(handle => ({ handle })) } });
      if (args[1] === 'close') closed.push(at('--terminal'));
      return json({ ok: true });
    }
    if (file === 'gh' && args[0] === 'pr') {
      const n = Number(args[2]) - 100, pr = prs.get(n)!;
      assert.deepEqual(args.slice(3, -1), ['--repo', 'chetwerikoff/orch', '--merge', '--match-head-commit', pr.head.sha, '--body']);
      hooks.beforeMerge?.();
      if (hooks.mergeRefused) { hooks.mergeRefused(); throw new Error('GraphQL: refused by a ruleset'); }
      const sha = mergeOnOrigin(n, undefined, args.at(-1));
      git(operator, 'push', '-q', 'origin', `${sha}:refs/heads/main`);
      Object.assign(pr, { merged_at: '2026-12-24T00:00:00Z', merge_commit_sha: sha, state: 'closed' });
      merges.push(sha);
      return '';
    }
    if (file === 'gh') {
      const method = args[args.indexOf('--method') + 1], url = new URL(args[args.indexOf('--method') + 2], 'https://x/');
      const path = url.pathname.replace('/repos/chetwerikoff/orch/', ''), n = Number(path.split('/')[1]);
      if (path === 'issues') return json([...issues.values()].filter(i => ['all', i.state].includes(url.searchParams.get('state')!) && (!url.searchParams.get('labels') || i.labels.some((l: any) => l.name === url.searchParams.get('labels')))));
      if (path === 'pulls') return json([prs.get(Number(url.searchParams.get('head')!.split('/').at(-1)))].filter(Boolean));
      if (/^pulls\/\d+$/.test(path)) return json(prs.get(n - 100));
      if (/^commits\/\w+$/.test(path)) return json({ parents: git(origin, 'show', '-s', '--format=%P', path.split('/')[1]).split(' ').map(sha => ({ sha })) });
      if (path.endsWith('/check-runs')) return json({ check_runs: [{ id: 1, app: { id: 1 }, name: 'test', status: 'completed', conclusion: 'success' }] });
      if (path.endsWith('/statuses')) return json([{ context: 'orch-review/gpt', state: 'success' }]);
      if (path.endsWith('/comments')) return json(n > 100 ? [comment(`orch-review\nhead-sha: ${prs.get(n - 100)!.head.sha}\nreviewer: gpt\nround: 1\nresult: NO_FINDINGS\nNO_FINDINGS`)] : []);
      if (path.endsWith('/events')) return json([]);
      if (path.includes('/labels/') && method === 'DELETE') { issues.get(n).labels = []; return json([]); }
      if (/^issues\/\d+$/.test(path)) { if (method === 'PATCH') issues.get(n).state = 'closed'; return json(issues.get(n)); }
    }
    throw new Error(`Unhandled ${file} ${args.join(' ')}`);
  };
  const env: Record<string, string | undefined> = { PATH: process.env.PATH, HOME: join(root, 'home'), STEP_LOG: log, ORCA_CLI_COMMAND: '/orca', ORCH_ORCHESTRATOR_SESSION: 'ses_orchestrator', OPENCODE_DB: '/db',
    ORCH_WORKER_FALLBACK_MODEL: 'a/b', ORCH_REVIEW_GPT_MODEL: 'a/b', ORCH_REVIEW_FALLBACK_MODEL: 'a/b', ORCH_MERGE_MODELS: 'a/first,b/second' };
  const runner = () => {
    const r = new Runner(operator, env, run, line => output.push(line), async () => undefined, async () => []);
    r.project = { owner: 'chetwerikoff', repo: 'orch', key: 'orch' };
    r.listViewers = async () => [];
    r.probeService = async () => true;
    r.serviceGeneration = async () => 'none';
    r.v2Api = async (operation, params = {}, body) => {
      const args = ['api', operation];
      for (const [k, v] of Object.entries(params)) args.push('--param', `${k}=${v}`);
      if (body !== undefined) args.push('--data', JSON.stringify(body));
      const output2 = await r.run('opencode2', args, r.cwd);
      return output2.trim() ? JSON.parse(output2) : undefined;
    };
    r.v2ReviewRun = async (value, input, cwd, session, file, prompt) => {
      const args = ['run', '--session', session, '-m', value];
      if (file !== undefined) args.push('--file', file);
      args.push(prompt);
      return r.run('opencode2', args, cwd);
    };
    return r;
  };
  const io: MergeIO = { step: runStep, holders: async () => [], wait: async () => {} };
  const unit = () => units.get('orch-merge-orch');
  // Runs the body of the started unit as systemd would; the unit then ends.
  const drive = async () => {
    const args = unit()!.args.slice(-2);
    const target: MergeTarget = args[0].startsWith('orch/') ? { train: args[0] } : { issue: Number(args[0]) };
    try { await mergeRun(runner(), target, args[1], io); } finally { units.delete('orch-merge-orch'); killed = false; }
  };
  let time = now;
  const tick = async (dryRun = false) => { time += 5 * 60_000; assert.equal(await runner().tick(dryRun, time), true, output.join('\n')); };
  const has = (cwd: string, ref: string) => { try { return git(cwd, 'rev-parse', '-q', '--verify', ref); } catch { return undefined; } };
  return { root, origin, operator, base, git, commit, issues, prs, trees, sessions, prompts, live, idle, panes, closed, merges, output, units, hooks, env, io, runner, run, unit, drive, tick, mergeOnOrigin,
    setOpenCodeModels: (models: string[]) => { openCodeModels = models; },
    head: (n = 1) => prs.get(n)!.head.sha as string,
    main: () => git(origin, 'rev-parse', 'main'),
    local: (n = 1) => has(operator, `refs/heads/orch/${n}`), remote: (n = 1) => has(origin, `refs/heads/orch/${n}`),
    labelled: (n = 1) => issues.get(n).labels.length > 0,
    agents: () => sessions.map(s => s.id).filter(id => /_merge_|_train_/.test(id)),
    text: (id: string) => prompts.get(id)!.at(-1).text as string,
    steps: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => line.split(' ')) : [],
    stepFails: (name: string, on = true) => on ? writeFileSync(`${log}.fail-${name}`, '') : rmSync(`${log}.fail-${name}`),
    note: (suffix: string) => readFileSync(`${log}.${suffix}`, 'utf8'),
    stop: (id: string, limit = false) => { delete live[id]; if (limit) idle.set(id, { id: 'i', type: 'idle', outcome: 'failed', error: { type: 'provider.chatgpt-limit', message: 'limit' }, time: { created: now } }); },
    done: () => rmSync(root, { recursive: true, force: true }) };
}
type World = ReturnType<typeof world>;
const scenario = (name: string, work: (w: World) => Promise<void>, count = 1, options = {}) => test(name, async () => {
  const w = world(count, options);
  try { await work(w); } catch (error) { console.log(w.output.join('\n')); throw error; } finally { w.done(); }
});
const session = (w: World, k = 1) => `ses_orch_1_merge_${w.head().slice(0, 7)}${k === 1 ? '' : `_${k}`}`;
const clean = (w: World, n = 1) => assert.deepEqual([existsSync(w.trees.get(n)!), w.local(n), w.remote(n)], [false, undefined, undefined]);
const kept = (w: World, n = 1) => assert.deepEqual([existsSync(w.trees.get(n)!), Boolean(w.local(n)), Boolean(w.remote(n))], [true, true, true]);

scenario('merge run: a clean READY PR is merged, adopted and cleaned up without a model', async w => {
  writeFileSync(join(w.operator, 'shared.txt'), 'operator edit\n'); // not in the PR
  writeFileSync(join(w.operator, 'notes.txt'), 'untracked\n');
  w.panes.set(w.trees.get(1)!, ['term_idle', 'term_shell']);
  await w.tick();
  assert.equal(w.unit()!.description, 'orch merge run: #1');
  assert.equal(w.merges.length, 0); // the tick did not wait for the run
  await w.drive();
  assert.equal(w.merges.length, 1);
  assert.deepEqual(w.git(w.origin, 'show', '-s', '--format=%P', w.main()).split(' '), [w.base, w.head()]);
  assert.equal(w.git(w.operator, 'rev-parse', 'HEAD'), w.main());
  assert.equal(readFileSync(join(w.operator, 'shared.txt'), 'utf8'), 'operator edit\n');
  assert.ok(existsSync(join(w.operator, 'notes.txt')));
  const steps = w.steps();
  assert.deepEqual(steps.map(s => s[1]), ['pre-merge', 'adopt', 'cleanup']);
  assert.deepEqual(steps[1].slice(2), [w.base, w.main()]);
  assert.equal(steps[2][2], w.trees.get(1));
  assert.match(w.note('tree'), /file1\.txt/); assert.match(w.note('tree'), /shared\.txt/);
  assert.equal(w.note('cwd').trim(), w.operator);
  assert.ok(!existsSync(steps[0][2]));
  assert.deepEqual(w.closed, ['term_idle', 'term_shell']);
  assert.equal(w.git(w.operator, 'worktree', 'list').split('\n').length, 1);
  clean(w); assert.ok(w.labelled());
  await w.tick();
  assert.ok(!w.labelled()); assert.equal(w.unit(), undefined); assert.deepEqual(w.agents(), []);
});

scenario('merge run: without the executable the merge agent starts, and the dry run says so', async w => {
  await w.tick(true);
  assert.ok(w.output.includes('#1 would start the merge agent (dry-run)'));
  await w.tick();
  assert.equal(w.unit(), undefined); assert.deepEqual(w.agents(), [session(w)]);
  assert.doesNotMatch(w.text(session(w)), /merge script/);
}, 1, { steps: false });

scenario('merge run: the dry run names the run and writes nothing', async w => {
  await w.tick(true);
  assert.ok(w.output.includes('#1 would start the merge run (dry-run)'));
  assert.equal(w.unit(), undefined); assert.deepEqual(w.agents(), []);
});

// Each failure: [failed step, last completed step, merged, arrange].
const failures: [string, string, boolean, (w: World) => void][] = [
  ['pre-merge', 'readiness', false, w => w.stepFails('pre-merge')],
  ['merge', 'pre-merge', false, w => { w.hooks.mergeRefused = () => {}; }],
  ['merge read-back', 'merge', true, w => { w.hooks.beforeMerge = () => {
    const sha = w.git(w.operator, 'commit-tree', `${w.base}^{tree}`, '-p', w.base, '-m', 'direct'); w.git(w.operator, 'push', '-q', 'origin', `${sha}:refs/heads/main`); }; }],
  ['fast-forward main', 'merge read-back', true, w => { w.commit(w.operator, 'diverged.txt', 'x'); }],
  ['fast-forward main', 'merge read-back', true, w => { writeFileSync(join(w.operator, 'file1.txt'), 'in the way'); }],
  ['adopt', 'fast-forward main', true, w => w.stepFails('adopt')],
  ['worktree check #1', 'adopt', true, w => { writeFileSync(join(w.trees.get(1)!, 'left.txt'), 'x'); }],
  ['worktree check #1', 'adopt', true, w => { w.commit(w.trees.get(1)!, 'unpushed.txt', 'x'); }],
  ['holder check #1', 'close panes #1', true, w => { w.io.holders = async () => ['42 sleep']; }],
  ['cleanup #1', 'holder check #1', true, w => w.stepFails('cleanup')],
];
for (const [step, last, merged, arrange] of failures) scenario(`merge run: a failure at ${step} starts one agent and deletes nothing (${arrange.toString().slice(5, 60).replace(/\s+/g, ' ')})`, async w => {
  arrange(w);
  await w.tick(); await w.drive();
  assert.deepEqual(w.agents(), [session(w)]);
  const text = w.text(session(w));
  assert.ok(text.includes(`stopped at the step "${step}"`), text);
  assert.match(text, new RegExp(`Completed steps: [^\\n]*${last}\\.`));
  assert.equal(/Do not merge until `pre-merge` passes/.test(text), !merged);
  assert.equal(/already merged/.test(text), merged);
  assert.equal(w.merges.length, merged ? 1 : 0);
  kept(w);
  // Neither a tick nor a repeated run starts a second agent while this one works.
  await w.tick(); assert.equal(w.unit(), undefined);
  await mergeRun(w.runner(), { issue: 1 }, w.head(), w.io);
  assert.deepEqual(w.agents(), [session(w)]); kept(w); assert.ok(w.labelled());
  // A usage limit: a run repeats the steps, and the next model gets the current failure.
  w.stop(session(w), true);
  await w.tick(); assert.ok(w.unit(), w.output.join('\n')); assert.equal(w.agents().length, 1);
  await w.drive();
  assert.deepEqual(w.agents(), [session(w), session(w, 2)]);
  assert.ok(w.text(session(w, 2)).includes(`stopped at the step "${step}"`));
  assert.equal(/Do not merge until `pre-merge` passes/.test(w.text(session(w, 2))), !merged);
  assert.equal(w.merges.length, merged ? 1 : 0); kept(w);
  // The list is exhausted: a merged Issue finishes as today, with its work preserved.
  w.stop(session(w, 2), true);
  if (merged) { await w.tick(); assert.ok(!w.labelled()); assert.equal(w.unit(), undefined); kept(w); }
});

scenario('merge run: the agent of a failed pre-merge gets the last 4 KB of output', async w => {
  w.io.step = async () => { throw Object.assign(new Error('exit 1'), { output: `START${'x'.repeat(9000)}END` }); };
  await w.tick(); await w.drive();
  const text = w.text(session(w));
  assert.ok(text.endsWith('xEND')); assert.ok(!text.includes('START')); assert.equal(/x+END$/.exec(text)![0].length, 4096);
});

scenario('merge run: pre-merge comes from main, adopt from the merged main', async w => {
  const tree = w.trees.get(1)!;
  writeFileSync(join(tree, STEPS), stepsFile('v2'));
  w.prs.get(1)!.head.sha = w.commit(tree, 'more.txt', 'x'); w.git(tree, 'push', '-q', 'origin', 'orch/1');
  await w.tick(); await w.drive();
  assert.deepEqual(w.steps().map(s => s.slice(0, 2).join(' ')), ['v1 pre-merge', 'v2 adopt', 'v2 cleanup']);
});

scenario('merge run: an ignored operator file in the way survives and is a failed step', async w => {
  const tree = w.trees.get(1)!;
  w.prs.get(1)!.head.sha = w.commit(tree, 'local.env', 'from the PR\n'); w.git(tree, 'push', '-q', 'origin', 'orch/1');
  writeFileSync(join(w.operator, '.git', 'info', 'exclude'), 'local.env\n');
  writeFileSync(join(w.operator, 'local.env'), 'operator\n');
  await w.tick(); await w.drive();
  assert.equal(readFileSync(join(w.operator, 'local.env'), 'utf8'), 'operator\n');
  assert.match(w.text(session(w)), /step "fast-forward main"/); kept(w);
});

scenario('merge run: a local edit of the executable is kept and not run', async w => {
  writeFileSync(join(w.operator, STEPS), stepsFile('edited'));
  await w.tick(); await w.drive();
  assert.deepEqual(w.steps().map(s => s.slice(0, 2).join(' ')), ['v1 pre-merge', 'v1 adopt', 'v1 cleanup']);
  assert.equal(readFileSync(join(w.operator, STEPS), 'utf8'), stepsFile('edited'));
  assert.equal(w.git(w.operator, 'worktree', 'list').split('\n').length, 1); clean(w); assert.deepEqual(w.agents(), []);
});

scenario('merge run: the prompt keeps the reason when the output is longer than 4 KB', async w => {
  w.commit(w.operator, STEPS, '#!/bin/sh\nhead -c 9000 /dev/zero | tr "\\0" x\nexit 7\n'); w.git(w.operator, 'push', '-q', 'origin', 'main');
  await w.tick(); await w.drive();
  const text = w.text(session(w));
  assert.match(text, /stopped at the step "pre-merge" \([^\n]*exit 7[^\n]*\)/); assert.match(text, /x{4096}$/);
});

// Another clone moves main; the operator's tracking ref stays stale.
function pushElsewhere(w: World, change: (clone: string) => void) {
  const clone = join(w.root, 'elsewhere');
  w.git(w.root, 'clone', '-q', w.origin, clone);
  w.git(clone, 'config', 'user.name', 'test'); w.git(clone, 'config', 'user.email', 'test@example.invalid');
  change(clone); w.git(clone, 'push', '-q', 'origin', 'main');
}
scenario('merge run: the opt-in is read at the live main, not at a stale tracking ref', async w => {
  pushElsewhere(w, clone => { mkdirSync(join(clone, 'scripts'), { recursive: true }); writeFileSync(join(clone, STEPS), stepsFile('v1')); chmodSync(join(clone, STEPS), 0o755); w.commit(clone, 'x.txt', 'x'); });
  const tracked = w.git(w.operator, 'rev-parse', 'origin/main');
  await w.tick(true);
  assert.match(w.output.join('\n'), new RegExp(`merge steps unverified: main ${w.main()} is not local`));
  assert.equal(w.git(w.operator, 'rev-parse', 'origin/main'), tracked);
  await w.tick();
  assert.ok(w.unit()); assert.deepEqual(w.agents(), []);
}, 1, { steps: false });

for (const [what, arrange] of Object.entries({
  'main moves during pre-merge': (w: World) => { w.io.step = async () => { const sha = w.git(w.operator, 'commit-tree', `${w.base}^{tree}`, '-p', w.base, '-m', 'x'); w.git(w.operator, 'push', '-q', 'origin', `${sha}:refs/heads/main`); }; },
  'the head moves during pre-merge': (w: World) => { w.io.step = async () => { w.prs.get(1)!.head.sha = 'c'.repeat(40); }; },
  'the refused PR is behind': (w: World) => { w.hooks.mergeRefused = () => { w.prs.get(1)!.mergeable_state = 'behind'; }; },
  'the worker is in a turn': (w: World) => { w.sessions.push({ id: 'ses_orch_1', location: { directory: w.trees.get(1) }, time: { created: now } }); w.live.ses_orch_1 = {}; },
  'the PR went back to draft': (w: World) => { w.prs.get(1)!.draft = true; },
  'the PR conflicts': (w: World) => {
    const tree = w.trees.get(1)!; w.prs.get(1)!.head.sha = w.commit(tree, 'shared.txt', 'pr\n'); w.git(tree, 'push', '-q', 'origin', 'orch/1');
    w.unit()!.args.splice(-1, 1, w.head());
    w.commit(w.operator, 'shared.txt', 'main\n'); w.git(w.operator, 'push', '-q', 'origin', 'main');
    const run = w.runner; let reads = 0;
    w.runner = run; w.io.wait = async () => { reads++; w.prs.get(1)!.mergeable = false; };
    const sha = w.head(); Object.defineProperty(w.prs.get(1)!, 'mergeable', { configurable: true, writable: true, value: true, enumerable: true }); assert.ok(sha && !reads);
    w.hooks.kill = (file, args) => { if (file === 'git' && args[0] === 'merge') w.prs.get(1)!.mergeable = false; return false; };
  },
})) scenario(`merge run: drift is no failure: ${what}`, async w => {
  await w.tick();
  arrange(w);
  await w.drive();
  assert.match(w.output.join('\n'), /merge run #1 ends: /);
  assert.deepEqual([w.merges.length, w.agents().length], [0, 0]); assert.ok(existsSync(w.trees.get(1)!)); assert.ok(w.labelled());
  assert.equal(w.git(w.operator, 'worktree', 'list').split('\n').length, 2);
});

const interruptions: [string, (w: World) => void][] = [
  ['after the merge', w => { w.hooks.kill = (file, args) => w.merges.length > 0 && file === 'git' && args[0] === 'fetch'; }],
  ['after the fast-forward', w => { const { step } = w.io; w.io.step = async (...a) => { if (a[1][0] === 'adopt') { w.hooks.kill = () => true; throw new Error('killed'); } return step(...a); }; }],
  ['during adopt', w => { const { step } = w.io; w.io.step = async (...a) => { await step(...a); if (a[1][0] === 'adopt') { w.hooks.kill = () => true; throw new Error('killed'); } }; }],
  ['during cleanup', w => { const { step } = w.io; w.io.step = async (...a) => { await step(...a); if (a[1][0] === 'cleanup') { w.hooks.kill = () => true; throw new Error('killed'); } }; }],
  ['after worktree removal', w => { w.hooks.kill = (file, args) => file === 'git' && args[0] === 'update-ref'; }],
  ['after local branch deletion', w => { w.hooks.kill = (file, args) => file === 'git' && args[0] === 'push' && args[1].startsWith('--force-with-lease'); }],
];
for (const state of ['open', 'closed']) for (const [when, arrange] of interruptions) scenario(`merge run: interrupted ${when}, the next run completes a merged PR of an ${state} Issue`, async w => {
  const { step } = w.io;
  arrange(w);
  await w.tick();
  await assert.rejects(w.drive(), /killed/);
  w.hooks.kill = undefined; w.io.step = step;
  if (state === 'closed') w.issues.get(1).state = 'closed';
  assert.equal(w.merges.length, 1);
  await w.tick();
  assert.ok(w.labelled()); assert.ok(w.unit());
  await w.tick(); assert.ok(w.labelled()); // the run is active
  await w.drive();
  clean(w); assert.equal(w.merges.length, 1); assert.deepEqual(w.agents(), []);
  for (const call of w.steps().filter(s => s[1] === 'adopt')) assert.deepEqual(call.slice(2), [w.base, w.main()]);
  assert.equal(w.steps().filter(s => s[1] === 'pre-merge').length, 1);
  await w.tick(); assert.ok(!w.labelled());
});

scenario('merge run: branches that moved off the landed head are preserved and do not keep orch:active', async w => {
  w.hooks.kill = (file, args) => file === 'git' && args[0] === 'update-ref';
  await w.tick(); await assert.rejects(w.drive()); w.hooks.kill = undefined;
  const moved = w.git(w.operator, 'commit-tree', `${w.head()}^{tree}`, '-p', w.head(), '-m', 'later');
  w.git(w.operator, 'update-ref', 'refs/heads/orch/1', moved);
  await w.tick(); await w.drive(); // the remote branch is still at the landed head
  assert.deepEqual([w.local(), w.remote()], [moved, undefined]);
  assert.match(w.output.join('\n'), new RegExp(`local branch orch/1 preserved: it is at ${moved}`));
  w.git(w.operator, 'push', '-q', 'origin', `${moved}:refs/heads/orch/1`);
  await w.tick();
  assert.equal(w.unit(), undefined); assert.ok(!w.labelled()); assert.deepEqual([w.local(), w.remote()], [moved, moved]);
});

scenario('merge run: a tick during the run starts nothing and builds no train with that PR', async w => {
  w.prs.get(2)!.draft = true;
  await w.tick();
  const unit = w.unit();
  w.prs.get(2)!.draft = false; // ready while the run of #1 is active
  await w.tick(true); await w.tick();
  assert.equal(w.unit(), unit); assert.deepEqual(w.agents(), []);
  assert.equal(w.git(w.origin, 'for-each-ref', 'refs/heads/orch/train'), '');
  assert.match(w.output.join('\n'), /#2 merge run waits: orch-merge-orch is active/);
}, 2);

scenario('merge run: no run starts while a merge or train agent of the project is active', async w => {
  for (const id of ['ses_orch_9_merge_abcdef0', 'ses_orch_train_abcdef0_2']) {
    w.live[id] = {}; await w.tick(); assert.equal(w.unit(), undefined, id); delete w.live[id];
  }
  w.units.set('orch-claude-x', { description: '[systemd-run] claude -p "orch-msg: msg_orch_9_merge_abc\\nMerge', args: [] });
  await w.tick(); assert.equal(w.unit(), undefined);
  // Another project's agent, and a worker whose prompt quotes a merge message, do not block.
  w.live.ses_leopoker_9_merge_abcdef0 = {};
  w.units.set('orch-claude-x', { description: '[systemd-run] claude -p "orch-msg: msg_orch_9_start_1\\norch-msg: msg_orch_9_merge_abc', args: [] });
  await w.tick(); assert.ok(w.unit());
});

scenario('merge run: the unit gets the project variables by name', async w => {
  await w.tick();
  const { args } = w.unit()!;
  const names = args.filter(a => a.startsWith('--setenv=')).map(a => a.slice(9)).sort();
  assert.deepEqual(names, ['OPENCODE_DB', 'ORCA_CLI_COMMAND', 'ORCH_MERGE_MODELS', 'ORCH_ORCHESTRATOR_SESSION', 'ORCH_REVIEW_FALLBACK_MODEL', 'ORCH_REVIEW_GPT_MODEL', 'ORCH_WORKER_FALLBACK_MODEL', 'PATH']);
  assert.equal(args[args.indexOf('--working-directory') + 1], w.operator);
  assert.deepEqual(args.slice(-3), ['merge-run', '1', w.head()]);
});

scenario('merge run: a session left without its prompt is no agent; the next failure prompts it', async w => {
  w.stepFails('pre-merge');
  w.sessions.push({ id: session(w), location: { directory: w.operator }, time: { created: now } });
  await w.tick(); assert.ok(w.unit());
  await w.drive();
  assert.deepEqual(w.agents(), [session(w)]); assert.match(w.text(session(w)), /step "pre-merge"/);
});

scenario('merge run: an agent that stopped without a limit has the last word', async w => {
  w.stepFails('adopt');
  await w.tick(); await w.drive(); w.stop(session(w));
  await w.tick();
  assert.equal(w.unit(), undefined); assert.ok(!w.labelled()); kept(w);
});

// Lands a train of both members on origin, as the runner's push does.
function land(w: World) {
  let tip = w.base;
  for (const n of [1, 2]) tip = w.mergeOnOrigin(n, tip);
  const name = trainBranchName(w.base, [1, 2]);
  w.git(w.operator, 'push', '-q', 'origin', `${tip}:refs/heads/main`, `${tip}:refs/heads/${name}`);
  return { name, tip, session: `ses_orch_train_${tip.slice(0, 7)}`, branch: () => w.git(w.origin, 'for-each-ref', `refs/heads/${name}`) !== '' };
}
const readsMerged = (w: World, sha: string) => { for (const pr of w.prs.values()) Object.assign(pr, { merged_at: '2026-12-24T00:00:00Z', merge_commit_sha: sha, state: 'closed' }); };

scenario('merge run: a landed train is adopted and every member cleaned up without a model', async w => {
  const train = land(w);
  await w.tick();
  assert.equal(w.unit()!.description, `orch merge run: train ${train.name}`);
  await w.drive(); // GitHub does not read merged_at yet: the remote branches stay
  for (const n of [1, 2]) assert.deepEqual([existsSync(w.trees.get(n)!), w.local(n), w.remote(n)], [false, undefined, w.head(n)]);
  assert.match(w.output.join('\n'), /ends: GitHub does not read merged_at yet for #1, #2/);
  await w.tick(); assert.ok(train.branch()); assert.ok(w.unit());
  readsMerged(w, train.tip);
  await w.drive();
  clean(w, 1); clean(w, 2);
  for (const call of w.steps().filter(s => s[1] === 'adopt')) assert.deepEqual(call.slice(2), [w.base, train.tip]);
  assert.deepEqual(w.steps().filter(s => s[1] === 'cleanup').map(s => s[2]), [w.trees.get(1), w.trees.get(2)]);
  await w.tick();
  assert.ok(!train.branch()); assert.deepEqual([w.labelled(1), w.labelled(2), w.unit()], [false, false, undefined]);
  assert.deepEqual(w.agents(), []); assert.equal(w.git(w.operator, 'rev-parse', 'HEAD'), train.tip);
}, 2);

scenario('merge run: a train failure starts the adoption agent, and a limit repeats the run', async w => {
  const train = land(w); readsMerged(w, train.tip); w.stepFails('adopt');
  await w.tick(); await w.drive();
  assert.deepEqual(w.agents(), [train.session]);
  assert.match(w.text(train.session), /stopped at the step "adopt"/); assert.match(w.text(train.session), /Do not merge anything/);
  assert.ok(w.text(train.session).includes(`adopt ${w.base} ${train.tip}`));
  kept(w, 1); kept(w, 2);
  await w.tick(); assert.equal(w.unit(), undefined);
  w.stop(train.session, true); await w.tick(); await w.drive();
  assert.deepEqual(w.agents(), [train.session, `${train.session}_2`]);
  w.stop(`${train.session}_2`); await w.tick();
  assert.ok(train.branch()); // a V2 adoption stop with no recorded outcome holds one tick
  await w.tick();
  assert.ok(!train.branch()); assert.equal(w.agents().length, 2);
}, 2);

scenario('merge run: a failed step resolves ORCH_MERGE_MODELS patterns and a no-match launches no agent', async w => {
  w.env.ORCH_MERGE_MODELS = 'openai/gpt-*-luna#medium';
  w.setOpenCodeModels(['openai/gpt-6-luna', 'openai/gpt-6.10-luna']);
  w.stepFails('pre-merge');
  await w.tick(); await w.drive();
  assert.deepEqual(w.agents(), [session(w)]);
  assert.deepEqual(w.sessions.find(s => s.id === session(w))!.model, { providerID: 'openai', id: 'gpt-6.10-luna', variant: 'medium' });
});

scenario('merge run: an unresolvable ORCH_MERGE_MODELS pattern launches no agent and names the variable', async w => {
  w.env.ORCH_MERGE_MODELS = 'openai/gpt-*-missing#medium';
  w.setOpenCodeModels(['openai/gpt-6-luna']);
  w.stepFails('pre-merge');
  await w.tick();
  await assert.rejects(w.drive(), /ORCH_MERGE_MODELS.*no model matches/);
  assert.deepEqual(w.agents(), []);
});

scenario('merge run: a member pushed after landing keeps its worktree and branches', async w => {
  const train = land(w);
  const tree = w.trees.get(2)!;
  w.prs.get(2)!.head.sha = w.commit(tree, 'later.txt', 'x'); w.git(tree, 'push', '-q', 'origin', 'orch/2');
  await w.tick(); assert.equal(w.unit()!.description, `orch merge run: train ${train.name}`);
  await w.drive();
  assert.deepEqual(w.agents(), [train.session]);
  assert.match(w.text(train.session), /step "member read-back #2"/);
  kept(w, 2); assert.equal(w.remote(2), w.head(2));
}, 2);

scenario('merge run: a member pushed while the cleanup hook runs keeps its worktree and branches', async w => {
  const train = land(w), { step } = w.io, tree = w.trees.get(1)!;
  w.io.step = async (...a) => {
    await step(...a);
    // The branch moved; the PR and the worktree still show the landed head.
    if (a[1][0] === 'cleanup') w.git(w.operator, 'push', '-q', 'origin', `${w.git(w.operator, 'commit-tree', `${w.head()}^{tree}`, '-p', w.head(), '-m', 'later')}:refs/heads/orch/1`);
  };
  await w.tick(); await w.drive();
  assert.match(w.text(train.session), /step "remove worktree #1"[^\n]*but the train landed/);
  assert.ok(existsSync(tree)); kept(w, 1); kept(w, 2);
}, 2);

scenario('merge run: a landed train without member worktrees or branches is still adopted', async w => {
  const train = land(w); readsMerged(w, train.tip);
  for (const n of [1, 2]) { w.git(w.operator, 'worktree', 'remove', w.trees.get(n)!); w.git(w.operator, 'branch', '-qD', `orch/${n}`); w.git(w.operator, 'push', '-q', 'origin', `:refs/heads/orch/${n}`); }
  await w.tick(); assert.ok(w.unit(), w.output.join('\n')); assert.ok(train.branch());
  await w.drive();
  assert.equal(w.git(w.operator, 'rev-parse', 'HEAD'), train.tip);
  assert.deepEqual(w.steps().map(s => s[1]), ['adopt']);
  await w.tick(); assert.ok(!train.branch()); assert.equal(w.unit(), undefined); assert.deepEqual(w.agents(), []);
}, 2);

test('project step: output tail, exit status, timeout of the whole group, and a process left behind', async () => {
  const sh = (script: string, timeout?: number) => runStep('/bin/sh', ['-c', script], tmpdir(), { PATH: process.env.PATH }, timeout);
  await sh('exit 0');
  await sh('sleep 60 & exit 0'); // the pipes stay open in the background process
  await assert.rejects(sh('echo out; echo err >&2; exit 4'), (e: any) => /exit 4/.test(e.message) && /out/.test(e.output) && /err/.test(e.output));
  await assert.rejects(sh('echo before; sleep 60; echo after', 200), (e: any) => /no exit within/.test(e.message) && /before/.test(e.output));
  await assert.rejects(runStep('/nonexistent/steps', ['adopt'], tmpdir(), {}), /ENOENT/);
});

test('holders: a process inside the worktree counts; a sibling and helpers of the shared OpenCode service do not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-holder-'));
  const inside = join(dir, 'issue-1'), sibling = join(dir, 'issue-10');
  mkdirSync(join(inside, 'sub'), { recursive: true }); mkdirSync(sibling);
  const children = [spawn('sleep', ['60'], { cwd: sibling })];
  try {
    assert.deepEqual(await listHolders(inside), []);
    children.push(spawn('/bin/sh', ['-c', 'sleep 60 & wait', 'opencode', 'serve'], { cwd: inside }));
    children.push(spawn('sleep', ['60'], { cwd: join(inside, 'sub') }));
    // argv[0] and flags as `opencode serve --service` shows them; its child is a helper.
    children.push(spawn('/bin/sh', ['-c', 'sleep 60 & wait', 'x', 'serve', '--service'], { cwd: inside, argv0: 'opencode' }));
    await new Promise(resolve => setTimeout(resolve, 200));
    const holders = await listHolders(inside);
    assert.deepEqual(holders.map(h => Number(h.split(' ')[0])).filter(pid => children.some(c => c.pid === pid)).sort(), [children[1].pid, children[2].pid].sort());
    assert.equal(holders.length, 3); // both sleeps and the first shell
  } finally {
    for (const child of children) { try { execFileSync('pkill', ['-P', String(child.pid)]); } catch {} child.kill(); }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli: merge-run needs an Issue number or train name and a full SHA', async () => {
  const errors: string[] = [];
  for (const args of [['1'], ['1', 'abc'], ['x', 'a'.repeat(40)]]) assert.equal(await cli(['merge-run', ...args], {} as Runner, line => errors.push(line)), 1);
  assert.ok(errors.every(e => /Usage/.test(e)));
});
