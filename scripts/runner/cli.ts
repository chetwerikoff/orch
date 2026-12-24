import { Runner } from './runtime.ts';
import { parseStartArgs } from './start.ts';
import { orchestratorChat } from './chat.ts';
import { bootstrap } from './bootstrap.ts';
import { mergeRun } from './merge-run.ts';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

// The project env file owns the role models. Values already in the environment win.
export function loadOrchEnv(home = homedir(), load: (path: string) => void = process.loadEnvFile) {
  const path = join(home, '.config/orch/orch.env');
  try {
    // loadEnvFile treats an unquoted `#` as a comment start and silently truncates the value.
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([^"'`\s].*)$/.exec(line);
      if (m && m[2].includes('#')) throw new Error(`orch.env ${m[1]}: unquoted '#' truncates the value; write ${m[1]}="…"`);
    }
    load(path);
  } catch (cause: any) {
    if (cause.message.startsWith('orch.env ')) throw cause;
    throw new Error(`Cannot load ${path}: ${cause.code === 'ENOENT' ? 'file is missing' : cause.message}; create it with the ORCH_* model variables (docs/runner.md).`);
  }
}

const isIssueNumber = (value: string) => /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));

export async function cli(argv: string[], runner = new Runner(process.cwd(), process.env), error = console.error) {
  try {
    if (Number(process.versions.node.split('.')[0]) !== 24) throw new Error('Runner requires Node 24.');
    const [command, ...args] = argv;
    if (command === 'tick' && (args.length === 0 || (args.length === 1 && args[0] === '--dry-run'))) {
      if (!await runner.tick(args.includes('--dry-run'))) return 1;
    }
    else if (command === 'orchestrator-start' && args.length === 0) await runner.orchestratorStart();
    else if (command === 'orchestrator-chat' && args.length === 0) await orchestratorChat(runner);
    else if (command === 'bootstrap' && args.length === 1) bootstrap(args[0]);
    // The body of the merge unit; the tick starts it, not a person.
    else if (command === 'merge-run' && args.length === 2 && /^[0-9a-f]{40}$/.test(args[1]) && (isIssueNumber(args[0]) || /^orch\/train\/[0-9a-f]{7}\/[1-9]\d*(?:-[1-9]\d*)+$/.test(args[0]))) {
      await mergeRun(runner, isIssueNumber(args[0]) ? { issue: Number(args[0]) } : { train: args[0] }, args[1]);
    }
    else if (command === 'start') {
      const parsed = parseStartArgs(args);
      await runner.start(parsed.number, parsed);
    }
    else if (command === 'say' && args.length === 2 && args[1] !== '--now' && (args[0] === 'orchestrator' || isIssueNumber(args[0]))) {
      await runner.say(args[0] === 'orchestrator' ? args[0] : Number(args[0]), args[1]);
    }
    else if (command === 'say' && args.length === 3 && args[1] === '--now' && isIssueNumber(args[0])) {
      await runner.say(Number(args[0]), args[2], undefined, undefined, true);
    }
    else throw new Error('Usage: node scripts/runner/cli.ts tick [--dry-run] | orchestrator-start | orchestrator-chat | bootstrap <target checkout> | start <Issue number> [--model <providerID>/<modelID>[#<variant>] --reason "<text>"] | say <Issue number> [--now] "<text>" | say orchestrator "<text>"');
    return 0;
  } catch (cause: any) {
    error(`runner: ${cause.message}`);
    return 1;
  }
}

if (import.meta.main) {
  try { loadOrchEnv(); process.exitCode = await cli(process.argv.slice(2)); }
  catch (cause: any) { console.error(`runner: ${cause.message}`); process.exitCode = 1; }
}
