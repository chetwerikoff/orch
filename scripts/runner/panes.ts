// Orca panes of finished or replaced sessions, found from live processes (docs/runner.md#panes).
import { readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { Run } from './runtime.ts';

// A process that runs inside an Orca pane.
export type Viewer = { argv: string[]; foreground: boolean; handle: string };
export type ListViewers = () => Promise<Viewer[]>;
// What a pane shows: an OpenCode session, or the unit whose journal it follows.
export type PaneTarget = { session: string } | { unit: string };

const HANDLE = 'ORCA_TERMINAL_HANDLE=';
// The `opencode2` launcher execs `opencode.exe`.
export const OPENCODE = ['opencode.exe', 'opencode2', 'opencode'];
// The process exited during the scan, or belongs to another user.
export const UNREADABLE = ['ENOENT', 'ESRCH', 'EACCES', 'EPERM'];

export async function listViewers(root = '/proc'): Promise<Viewer[]> {
  const viewers: Viewer[] = [];
  for (const pid of await readdir(root)) {
    if (!/^\d+$/.test(pid)) continue;
    const read = (file: string) => readFile(join(root, pid, file), 'utf8');
    try {
      // Only this variable is taken from the environment; the rest is never kept or printed.
      const handle = (await read('environ')).split('\0').find(v => v.startsWith(HANDLE))?.slice(HANDLE.length);
      if (!handle) continue;
      const argv = (await read('cmdline')).split('\0');
      const stat = await read('stat');
      // After `(comm)`, which may hold spaces: state ppid pgrp session tty_nr tpgid.
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      viewers.push({ argv, handle, foreground: fields[2] === fields[5] });
    } catch (error: any) { if (!UNREADABLE.includes(error.code)) throw error; }
  }
  return viewers;
}

// The viewer program and whole argv elements only. A background or tool-run process inherits its agent's pane
// handle, so only the foreground job of a terminal is that pane's viewer.
function shows({ argv, foreground }: Viewer, target: PaneTarget): boolean {
  const names = (flag: string, value: string) => argv.some((a, i) => a === flag && argv[i + 1] === value);
  if (!foreground) return false;
  const program = basename(argv[0]);
  return 'session' in target ? OPENCODE.includes(program) && names('--session', target.session) : program === 'journalctl' && names('-u', target.unit);
}

export const oneLine = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim();

export type PaneIO = { run: Run; orca: () => string; print: (line: string) => void; cwd?: string; list?: ListViewers };

// Closes only the view: the session and its transcript stay. Never throws.
export async function closePanes(targets: PaneTarget[], io: PaneIO, dryRun = false): Promise<void> {
  const name = (t: PaneTarget) => 'session' in t ? t.session : t.unit;
  const panes = new Map<string, string>();
  try {
    const viewers = await (io.list ?? listViewers)();
    for (const target of targets) for (const viewer of viewers) if (shows(viewer, target)) panes.set(viewer.handle, name(target));
  } catch (error) { return io.print(`pane lookup failed for ${targets.map(name).join(', ')}: ${oneLine(error)}`); }
  if (!panes.size) return io.print(`no pane to close for ${targets.map(name).join(', ')}`);
  for (const [handle, shown] of panes) {
    if (dryRun) { io.print(`would close pane ${handle} of ${shown} (dry-run)`); continue; }
    try {
      const result = JSON.parse(await io.run(io.orca(), ['terminal', 'close', '--terminal', handle, '--json'], io.cwd));
      if (!result.ok) throw new Error(JSON.stringify(result.error));
      io.print(`closed pane ${handle} of ${shown}`);
    } catch (error) { io.print(`pane ${handle} of ${shown} not closed: ${oneLine(error)}`); }
  }
}
