import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Run } from './runtime.ts';

const TITLE = 'title:';

// ORCH_ARCHITECT_TERMINAL is a `term_*` handle or `title:<exact pane title>`. Orca gives every
// pane a new handle after a reboot, so the title form is resolved against the live terminal list:
// the single terminal in the project checkout whose title matches exactly. When the list has no
// match, each project terminal's `terminal show` title is checked too.
export async function resolveArchitectTerminal(value: string, project: string, orca: string, run: Run): Promise<string> {
  if (!value.startsWith(TITLE)) return value;
  const title = value.slice(TITLE.length);
  const listed = JSON.parse(await run(orca, ['terminal', 'list', '--json'], project));
  const terminals: any[] = listed?.result?.terminals ?? [];
  const path = resolve(project);
  const inProject = (t: any) => typeof t.worktreePath === 'string' && resolve(t.worktreePath) === path;
  let matches = terminals.filter(t => t.title === title && inProject(t));
  if (matches.length === 0) {
    matches = [];
    for (const terminal of terminals.filter(inProject)) {
      try {
        const shown = JSON.parse(await run(orca, ['terminal', 'show', '--terminal', terminal.handle, '--json'], project));
        if (shown?.result?.terminal?.title === title) matches.push(terminal);
      } catch {
        // A terminal can close between list and show; it is not a match.
      }
    }
  }
  if (matches.length !== 1) {
    throw new Error(`ORCH_ARCHITECT_TERMINAL title:${title}: ${matches.length} terminals in ${path} have that title; expected exactly one.`);
  }
  return matches[0].handle;
}

const execRun: Run = (file, args, cwd) => new Promise((ok, fail) =>
  execFile(file, args, { cwd, maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => error ? fail(error) : ok(stdout)));

// `node architect-terminal.ts` prints the handle for the project checkout in the current directory.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const value = process.env.ORCH_ARCHITECT_TERMINAL;
    if (!value) throw new Error('Missing ORCH_ARCHITECT_TERMINAL.');
    const orca = process.env.ORCA_CLI_COMMAND;
    if (value.startsWith(TITLE) && !orca) throw new Error('Missing ORCA_CLI_COMMAND.');
    console.log(await resolveArchitectTerminal(value, process.cwd(), orca ?? '', execRun));
  } catch (error: any) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
