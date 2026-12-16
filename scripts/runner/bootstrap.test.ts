import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bootstrap } from './bootstrap.ts';
import { cli } from './cli.ts';

const start = '<!-- orch-policy:start -->';
const end = '<!-- orch-policy:end -->';

function fixture() {
  const home = mkdtempSync(path.join(tmpdir(), 'bootstrap-'));
  const root = path.join(home, 'Projects/orch');
  const target = path.join(home, 'target');
  mkdirSync(path.join(root, '.claude/skills/alpha'), { recursive: true });
  mkdirSync(path.join(root, 'docs'));
  mkdirSync(target);
  writeFileSync(path.join(root, 'AGENTS.md'), `# AGENTS.md\n\nOrch-only intro.\n\n${start}\n## Rules\n\nSee [flow](docs/flow.md#top), [self](AGENTS.md#rules), [web](https://x.test/a), [here](#local).\n${end}\n\n## Status\n\nOrch-only.\n`);
  writeFileSync(path.join(root, '.claude/skills/alpha/SKILL.md'), 'Read [flow](../../../docs/flow.md#a) and [policy](../../../AGENTS.md#rules).\n');
  writeFileSync(path.join(root, '.claude/skills/alpha/data.txt'), '[x](../../../docs/flow.md)');
  const read = (file: string) => readFileSync(path.join(target, file), 'utf8');
  return { home, root, target, read, run: () => bootstrap(target, root, home) };
}

test('bootstrap appends the policy block to an AGENTS.md without markers and rewrites links', () => {
  const { target, read, run } = fixture();
  writeFileSync(path.join(target, 'AGENTS.md'), '# Target\n\nOwn rules.');
  run();
  assert.equal(read('AGENTS.md'), `# Target\n\nOwn rules.\n\n${start}\n## Rules\n\nSee [flow](~/Projects/orch/docs/flow.md#top), [self](AGENTS.md#rules), [web](https://x.test/a), [here](#local).\n${end}\n`);
  assert.equal(read('.claude/skills/alpha/SKILL.md'), 'Read [flow](~/Projects/orch/docs/flow.md#a) and [policy](../../../AGENTS.md#rules).\n');
  assert.equal(read('.claude/skills/alpha/data.txt'), '[x](../../../docs/flow.md)');
});

test('bootstrap creates a missing AGENTS.md and writes absolute links outside home', () => {
  const { home, root, target, read } = fixture();
  bootstrap(target, root, path.join(home, 'elsewhere'));
  assert.ok(read('AGENTS.md').startsWith(`${start}\n## Rules`));
  assert.ok(read('AGENTS.md').includes(`[flow](${root}/docs/flow.md#top)`));
});

test('bootstrap replaces between existing markers, keeps outside text, and reruns byte-identically', () => {
  const { target, read, run } = fixture();
  writeFileSync(path.join(target, 'AGENTS.md'), `Before\n${start}\nstale\n${end}\nAfter\n`);
  run();
  const first = read('AGENTS.md');
  assert.ok(first.startsWith(`Before\n${start}\n## Rules`));
  assert.ok(first.endsWith(`${end}\nAfter\n`));
  assert.ok(!first.includes('stale'));
  const skill = read('.claude/skills/alpha/SKILL.md');
  run();
  assert.equal(read('AGENTS.md'), first);
  assert.equal(read('.claude/skills/alpha/SKILL.md'), skill);
  // appended-then-rerun is also stable
  writeFileSync(path.join(target, 'AGENTS.md'), 'Own\n');
  run();
  const appended = read('AGENTS.md');
  run();
  assert.equal(read('AGENTS.md'), appended);
});

test('bootstrap copies skills over same-named directories only', () => {
  const { target, read, run } = fixture();
  mkdirSync(path.join(target, '.claude/skills/alpha'), { recursive: true });
  mkdirSync(path.join(target, '.claude/skills/own'), { recursive: true });
  writeFileSync(path.join(target, '.claude/skills/alpha/old.md'), 'old');
  writeFileSync(path.join(target, '.claude/skills/own/SKILL.md'), 'mine');
  run();
  assert.equal(read('.claude/skills/own/SKILL.md'), 'mine');
  assert.deepEqual(readdirSync(path.join(target, '.claude/skills/alpha')).sort(), ['SKILL.md', 'data.txt']);
});

for (const [name, text] of [
  ['lone start marker', `a\n${start}\nb\n`],
  ['lone end marker', `a\n${end}\nb\n`],
  ['reversed markers', `${end}\nb\n${start}\n`],
  ['duplicate markers', `${start}\n${end}\n${start}\n${end}\n`],
] as const) {
  test(`bootstrap refuses ${name} before writing anything`, () => {
    const { target, run } = fixture();
    writeFileSync(path.join(target, 'AGENTS.md'), text);
    assert.throws(run, /orch-policy markers/);
    assert.equal(readFileSync(path.join(target, 'AGENTS.md'), 'utf8'), text);
    assert.ok(!existsSync(path.join(target, '.claude')));
  });
}

test('bootstrap refuses a missing target, a file target, and the orch root', () => {
  const { home, root, target } = fixture();
  assert.throws(() => bootstrap(path.join(home, 'missing'), root, home), /not an existing directory/);
  writeFileSync(path.join(home, 'file'), '');
  assert.throws(() => bootstrap(path.join(home, 'file'), root, home), /not an existing directory/);
  assert.throws(() => bootstrap(root, root, home), /orch root/);
  assert.throws(() => bootstrap(path.join(root, 'docs/..'), root, home), /orch root/);
  assert.ok(existsSync(path.join(root, '.claude/skills/alpha/SKILL.md')));
  assert.ok(existsSync(target));
});

test('cli bootstrap installs the real orch policy and rejects wrong arguments', async () => {
  const { target } = fixture();
  const errors: string[] = [];
  assert.equal(await cli(['bootstrap', target], undefined, e => errors.push(e)), 0);
  assert.ok(readFileSync(path.join(target, 'AGENTS.md'), 'utf8').includes('## Principles'));
  assert.ok(existsSync(path.join(target, '.claude/skills/investigate-root-cause/SKILL.md')));
  assert.equal(await cli(['bootstrap'], undefined, e => errors.push(e)), 1);
  assert.match(errors[0], /bootstrap <target checkout>/);
});
