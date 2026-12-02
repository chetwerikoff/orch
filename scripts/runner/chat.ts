import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import type { Readable } from 'node:stream';
import type { EventEmitter } from 'node:events';
import { CursorBackend } from './cursor.ts';
import type { Runner } from './runtime.ts';

export async function orchestratorChat(runner: Runner, input: Readable = process.stdin, start = spawn, report = console.error, signals: EventEmitter = process, wait: (ms: number) => Promise<unknown> = delay) {
  const backend = await runner.orchestratorBackend();
  if (!(backend instanceof CursorBackend)) throw new Error('orchestrator-chat requires ORCH_ORCHESTRATOR_MODEL=cursor/<model>.');
  // The fresh pane cannot use orchestrator-start's in-memory bootstrap chat ID.
  for (let elapsed = 0; !await backend.chat(); elapsed += 2000) {
    if (elapsed >= 2 * 60_000) throw new Error('Timed out waiting 2 minutes for the orchestrator transcript; inspect Cursor startup and reopen the pane.');
    await wait(2000);
  }
  const journal = start('journalctl', ['--user', '-f', '-o', 'cat', '-u', await backend.unit()], { stdio: ['ignore', 'inherit', 'inherit'] });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let stopped = false;
  let sending: ReturnType<typeof spawn> | undefined;
  const stop = () => { stopped = true; sending?.kill(); journal.kill(); lines.close(); };
  signals.on('SIGINT', stop);
  lines.on('SIGINT', stop);
  journal.on('error', error => { report(error.message); stop(); });
  try {
    for await (const line of lines) {
      if (stopped) break;
      if (!line.trim()) continue;
      try {
        sending = start(process.execPath, [fileURLToPath(new URL('./cli.ts', import.meta.url)), 'say', 'orchestrator', line], {
          cwd: runner.cwd, env: runner.env, stdio: ['ignore', 'ignore', 'inherit'],
        });
        const child = sending;
        const code = await new Promise<number | null>((resolve, reject) => {
          child.once('error', reject);
          child.once('close', resolve);
        });
        if (!stopped) report(code === 0 ? 'sent' : `send failed (exit ${code ?? 'signal'})`);
      } catch (error: any) {
        if (!stopped) report(error.message);
      } finally { sending = undefined; }
    }
  } finally {
    stop();
    signals.off('SIGINT', stop);
    lines.off('SIGINT', stop);
  }
}
