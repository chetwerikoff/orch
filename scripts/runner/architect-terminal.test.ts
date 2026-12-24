import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveArchitectTerminal } from './architect-terminal.ts';
import type { Run } from './runtime.ts';

const project = '/home/u/Projects/LeoPoker';
const title = 'Переезд оркестратора';
const terminal = (handle: string, worktreePath: string, t: string) => ({ handle, worktreePath, title: t });
const listing = (...terminals: object[]): Run => async (file, args, cwd) => {
  assert.equal(file, '/orca-cli');
  assert.deepEqual(args, ['terminal', 'list', '--json']);
  assert.equal(cwd, project);
  return JSON.stringify({ ok: true, result: { terminals } });
};
const showing = (...entries: Array<{ terminal: object; show: string | Error }>) => {
  const shown: string[] = [];
  const run: Run = async (file, args, cwd) => {
    assert.equal(file, '/orca-cli');
    assert.equal(cwd, project);
    if (args[0] === 'terminal' && args[1] === 'list') {
      assert.deepEqual(args, ['terminal', 'list', '--json']);
      return JSON.stringify({ ok: true, result: { terminals: entries.map(e => e.terminal) } });
    }
    assert.equal(args[0], 'terminal');
    assert.equal(args[1], 'show');
    assert.equal(args[2], '--terminal');
    assert.equal(args[4], '--json');
    const handle = args[3];
    shown.push(handle);
    const entry = entries.find(e => (e.terminal as any).handle === handle);
    if (!entry) throw new Error(`unexpected handle ${handle}`);
    if (entry.show instanceof Error) throw entry.show;
    return JSON.stringify({ ok: true, result: { terminal: { title: entry.show } } });
  };
  return { run, shown };
};
const resolve = (value: string, run: Run) => resolveArchitectTerminal(value, project, '/orca-cli', run);

test('a plain term_* handle is returned unchanged without listing terminals', async () => {
  const run: Run = async () => { throw new Error('must not list'); };
  assert.equal(await resolve('term_abc', run), 'term_abc');
});

test('title: resolves the single terminal in the project checkout with that exact title', async () => {
  const calls: string[][] = [];
  const list = listing(
    terminal('term_other_path', '/home/u/Projects/orch', title),
    terminal('term_other_title', project, `${title} 2`),
    terminal('term_match', project, title));
  const run: Run = async (file, args, cwd) => {
    calls.push(args);
    return list(file, args, cwd);
  };
  assert.equal(await resolve(`title:${title}`, run), 'term_match');
  assert.deepEqual(calls, [['terminal', 'list', '--json']]);
});

test('title: with no match errors naming the title', async () => {
  await assert.rejects(resolve(`title:${title}`, listing(terminal('term_x', project, 'other'))), new RegExp(`title:${title}.*0 terminals`));
});

test('title: with two matches errors naming the title', async () => {
  const run = listing(terminal('term_a', project, title), terminal('term_b', project, title));
  await assert.rejects(resolve(`title:${title}`, run), new RegExp(`title:${title}.*2 terminals`));
});

test('title: falls back to terminal show when the list title is another title', async () => {
  const { run, shown } = showing(
    { terminal: terminal('term_tab', project, 'ARCH Orch'), show: title });
  assert.equal(await resolve(`title:${title}`, run), 'term_tab');
  assert.deepEqual(shown, ['term_tab']);
});

test('title: a failed show counts as no match and other terminals are still checked', async () => {
  const { run, shown } = showing(
    { terminal: terminal('term_closed', project, 'ARCH Orch'), show: new Error('closed') },
    { terminal: terminal('term_open', project, 'ARCH Orch'), show: title });
  assert.equal(await resolve(`title:${title}`, run), 'term_open');
  assert.deepEqual(shown, ['term_closed', 'term_open']);
});

test('title: errors on zero or several matches in terminal show', async () => {
  const none = showing(
    { terminal: terminal('term_a', project, 'ARCH Orch'), show: 'other' },
    { terminal: terminal('term_b', project, 'ARCH Orch'), show: new Error('closed') });
  await assert.rejects(resolve(`title:${title}`, none.run), new RegExp(`title:${title}.*0 terminals`));
  assert.deepEqual(none.shown, ['term_a', 'term_b']);
  const several = showing(
    { terminal: terminal('term_a', project, 'ARCH Orch'), show: title },
    { terminal: terminal('term_b', project, 'ARCH Orch'), show: title });
  await assert.rejects(resolve(`title:${title}`, several.run), new RegExp(`title:${title}.*2 terminals`));
  assert.deepEqual(several.shown, ['term_a', 'term_b']);
});

test('title: terminal show never reads terminals of other checkouts', async () => {
  const { run, shown } = showing(
    { terminal: terminal('term_other', '/home/u/Projects/orch', title), show: title },
    { terminal: terminal('term_project', project, 'ARCH Orch'), show: 'other' });
  await assert.rejects(resolve(`title:${title}`, run), new RegExp(`title:${title}.*0 terminals`));
  assert.deepEqual(shown, ['term_project']);
});

test('architect-weekly.sh finds the resolver when invoked by a relative path for another project', () => {
  const home = mkdtempSync(join(tmpdir(), 'weekly-'));
  try {
    mkdirSync(join(home, 'Projects/X'), { recursive: true });
    mkdirSync(join(home, '.config/orch'), { recursive: true });
    const orca = join(home, 'orca');
    writeFileSync(orca, '#!/usr/bin/env bash\necho "SEND $*"\n', { mode: 0o755 });
    writeFileSync(join(home, '.config/orch/X.env'), `ORCH_ARCHITECT_TERMINAL=term_plain\nORCA_CLI_COMMAND=${orca}\n`);
    const checkout = fileURLToPath(new URL('../..', import.meta.url));
    const result = spawnSync('bash', ['scripts/architect-weekly.sh', 'X'], { cwd: checkout, env: { ...process.env, HOME: home }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /SEND terminal send --terminal term_plain /);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
