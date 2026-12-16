import { Runner } from './runtime.ts';
import { parseStartArgs } from './start.ts';
import { orchestratorChat } from './chat.ts';
import { bootstrap } from './bootstrap.ts';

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
    else if (command === 'start') {
      const { number, model } = parseStartArgs(args);
      await runner.start(number, model);
    }
    else if (command === 'say' && args.length === 2 && (args[0] === 'orchestrator' || (/^[1-9]\d*$/.test(args[0]) && Number.isSafeInteger(Number(args[0]))))) {
      await runner.say(args[0] === 'orchestrator' ? args[0] : Number(args[0]), args[1]);
    }
    else throw new Error('Usage: node scripts/runner/cli.ts tick [--dry-run] | orchestrator-start | orchestrator-chat | bootstrap <target checkout> | start <Issue number> [--model <providerID>/<modelID>[#<variant>]] | say <Issue number> "<text>" | say orchestrator "<text>"');
    return 0;
  } catch (cause: any) {
    error(`runner: ${cause.message}`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = await cli(process.argv.slice(2));
