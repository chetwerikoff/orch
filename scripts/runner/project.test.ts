import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseOrigin, projectKey, workerSession, workerPattern, chatPattern, mergeSession, trainSession, orchCli, orchPath, shellWord } from './project.ts';
import { messageID, isSmokeStart } from './decide.ts';

test('origin parsing accepts the https and ssh GitHub forms, with or without .git', () => {
  for (const url of ['https://github.com/acme/Widget.git', 'https://github.com/acme/Widget', 'git@github.com:acme/Widget.git', 'git@github.com:acme/Widget\n']) {
    assert.deepEqual(parseOrigin(url), { owner: 'acme', repo: 'Widget', key: 'widget' });
  }
  assert.deepEqual(parseOrigin('https://github.com/chetwerikoff/orch.git'), { owner: 'chetwerikoff', repo: 'orch', key: 'orch' });
});

test('a non-GitHub origin is a configuration error naming the origin URL', () => {
  for (const url of ['https://gitlab.com/acme/Widget.git', 'git@github.com.evil.test:acme/Widget.git', '/srv/git/widget.git', 'https://github.com/acme/Widget/extra', 'https://github.com/acme/a?b', '']) {
    assert.throws(() => parseOrigin(url), error => error instanceof Error && /^Configuration error: origin /.test(error.message) && error.message.includes(url.trim() || '(empty)'));
  }
});

test('project keys lowercase and replace every character outside [a-z0-9]', () => {
  assert.equal(projectKey('orch'), 'orch');
  assert.equal(projectKey('LeoPoker'), 'leopoker');
  assert.equal(projectKey('AppliedIn'), 'appliedin');
  assert.equal(projectKey('a-b.C'), 'a_b_c');
  assert.equal(projectKey('a_b'), projectKey('a-b'));
});

test('orch names and message IDs are byte-identical to the pre-key literals', () => {
  assert.equal(workerSession('orch', 7), 'ses_orch_7');
  assert.equal(workerSession('orch', 7, 3), 'ses_orch_7_3');
  assert.equal(mergeSession('orch', 7, 'abcdef0123'), 'ses_orch_7_merge_abcdef0');
  assert.equal(trainSession('orch', 'abcdef0123'), 'ses_orch_train_abcdef0');
  assert.equal(messageID('orch', 7, 'start', 1), 'msg_orch_7_start_1');
  assert.equal(messageID('orch', 0, 'queue', '3-5_a1'), 'msg_orch_0_queue_3-5_a1');
});

test('widget names, discovery patterns and smoke detection never match orch', () => {
  assert.equal(workerSession('widget', 3), 'ses_widget_3');
  assert.equal(mergeSession('widget', 3, 'abcdef0123'), 'ses_widget_3_merge_abcdef0');
  assert.equal(trainSession('widget', 'abcdef0123'), 'ses_widget_train_abcdef0');
  assert.ok(workerPattern('widget', 3).test('ses_widget_3') && workerPattern('widget', 3).test('ses_widget_3_2'));
  assert.ok(!workerPattern('widget', 3).test('ses_orch_3') && !workerPattern('widget', 3).test('ses_widget_3_merge_abcdef0'));
  assert.ok(chatPattern('widget').test('ses_widget_3') && chatPattern('widget').test('ses_widget_3_2') && !chatPattern('widget').test('ses_orch_3'));
  assert.equal(messageID('widget', 3, 'start', 1), 'msg_widget_3_start_1');
  assert.equal(messageID('widget', 3, 'smoke', 'abc'), 'msg_widget_3_smoke_abc');
  assert.ok(isSmokeStart('widget', 3, 'msg_widget_3_smoke_abc'));
  assert.ok(!isSmokeStart('widget', 3, 'msg_orch_3_smoke_abc'));
  assert.ok(!isSmokeStart('widget', 3, 'msg_widget_3_smoke_fix_abc'));
});

test('orch-owned paths are absolute and shell words quote only when needed', () => {
  assert.ok(orchCli().startsWith('/') && orchCli().endsWith('/scripts/runner/cli.ts'));
  assert.ok(orchPath('docs/flow.md').startsWith('/') && orchPath('docs/flow.md').endsWith('/docs/flow.md'));
  assert.equal(shellWord('/home/a/orch/cli.ts'), '/home/a/orch/cli.ts');
  assert.equal(shellWord("/home/a b/it's"), `'/home/a b/it'\\''s'`);
});
