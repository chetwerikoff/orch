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
const resolve = (value: string, run: Run) => resolveArchitectTerminal(value, project, '/orca-cli', run);

test('a plain term_* handle is returned unchanged without listing terminals', async () => {
  const run: Run = async () => { throw new Error('must not list'); };
  assert.equal(await resolve('term_abc', run), 'term_abc');
});

test('title: resolves the single terminal in the project checkout with that exact title', async () => {
  const run = listing(
    terminal('term_other_path', '/home/u/Projects/orch', title),
    terminal('term_other_title', project, `${title} 2`),
    terminal('term_match', project, title));
  assert.equal(await resolve(`title:${title}`, run), 'term_match');
});

test('title: with no match errors naming the title', async () => {
  await assert.rejects(resolve(`title:${title}`, listing(terminal('term_x', project, 'other'))), new RegExp(`title:${title}.*0 terminals`));
});

test('title: with two matches errors naming the title', async () => {
  const run = listing(terminal('term_a', project, title), terminal('term_b', project, title));
  await assert.rejects(resolve(`title:${title}`, run), new RegExp(`title:${title}.*2 terminals`));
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
