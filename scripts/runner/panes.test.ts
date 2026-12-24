import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closePanes, listViewers } from './panes.ts';
import type { PaneTarget } from './panes.ts';

// A fake /proc: one directory per process.
async function host(processes: { argv: string[]; handle?: string; background?: boolean; vanished?: boolean }[]) {
  const root = await mkdtemp(join(tmpdir(), 'orch-proc-'));
  await mkdir(join(root, 'self'));
  for (const [i, p] of processes.entries()) {
    const pid = 100 + i, dir = join(root, String(pid));
    await mkdir(dir);
    await writeFile(join(dir, 'environ'), `SECRET=hidden\0${p.handle ? `ORCA_TERMINAL_HANDLE=${p.handle}\0` : ''}`);
    if (p.vanished) continue;
    await writeFile(join(dir, 'cmdline'), `${p.argv.join('\0')}\0`);
    await writeFile(join(dir, 'stat'), `${pid} (a b) c) S 1 ${pid} ${pid} 34816 ${p.background ? 1 : pid} 0 0`);
  }
  return root;
}

async function close(processes: Parameters<typeof host>[0], targets: PaneTarget[], reply: () => string = () => '{"ok":true}') {
  const root = await host(processes);
  const closed: string[] = [], lines: string[] = [];
  await closePanes(targets, {
    run: async (_file, args) => { closed.push(args[args.indexOf('--terminal') + 1]); return reply(); },
    orca: () => '/orca-cli', print: line => lines.push(line), list: () => listViewers(root),
  });
  await rm(root, { recursive: true });
  return { closed, lines };
}

const tui = (id: string) => ['/opt/opencode/bin/opencode.exe', '--session', id];

test('only the exact session is matched, as whole argv elements of a foreground process', async () => {
  const { closed } = await close([
    { argv: tui('ses_x_1319'), handle: 'term_exact' },
    { argv: ['/usr/bin/opencode', '--session', 'ses_x_1319'], handle: 'term_exact' }, // one pane
    { argv: tui('ses_x_1319_2'), handle: 'term_longer_name' },
    { argv: ['sh', '-c', 'opencode2 --session ses_x_1319'], handle: 'term_mention' },
    { argv: ['grep', 'ses_x_1319'], handle: 'term_search' },
    { argv: ['node', 'diagnose.js', '--session', 'ses_x_1319'], handle: 'term_other_program' },
    { argv: tui('ses_x_1319'), handle: 'term_background', background: true },
    { argv: tui('ses_x_1319') },
  ], [{ session: 'ses_x_1319' }]);
  assert.deepEqual(closed, ['term_exact']);
});

test('a unit is matched only by the journalctl that follows it', async () => {
  const unit = 'orch-claude-1';
  const { closed, lines } = await close([
    { argv: ['journalctl', '--user', '-f', '-u', unit], handle: 'term_journal' },
    { argv: ['journalctl', '--user', '-f', '-u', `${unit}0`], handle: 'term_other' },
    { argv: ['journalctl', '--user', '-f', '-u', unit], handle: 'term_tool_run', background: true },
    { argv: ['systemctl', '--user', 'status', '-u', unit], handle: 'term_shell' },
  ], [{ unit }]);
  assert.deepEqual(closed, ['term_journal']);
  assert.deepEqual(lines, [`closed pane term_journal of ${unit}`]);
});

test('no match, a vanished process or an Orca error prints one line and does not throw', async () => {
  const target = [{ session: 'ses_x_1' }];
  for (const processes of [[], [{ argv: tui('ses_x_1'), handle: 'term_gone', vanished: true }]]) {
    assert.deepEqual(await close(processes, target), { closed: [], lines: ['no pane to close for ses_x_1'] });
  }
  const one = [{ argv: tui('ses_x_1'), handle: 'term_1' }];
  assert.deepEqual((await close(one, target, () => '{"ok":false,"error":"stale handle"}')).lines, ['pane term_1 of ses_x_1 not closed: "stale handle"']);
  assert.deepEqual((await close(one, target, () => { throw new Error('Command failed\n  orca'); })).lines, ['pane term_1 of ses_x_1 not closed: Command failed orca']);
  const lines: string[] = [];
  await closePanes(target, { run: async () => '', orca: () => '/orca-cli', print: line => lines.push(line), list: () => listViewers('/nonexistent-proc') });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^pane lookup failed for ses_x_1: ENOENT/);
});
