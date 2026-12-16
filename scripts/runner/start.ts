import { envModel, parseModel } from './models.ts';
import type { WorkerModel } from './models.ts';

export function parseStartArgs(args: string[], env: Record<string, string | undefined>): { number: number; model: WorkerModel } {
  const usage = 'Usage: start <Issue number> [--model <providerID>/<modelID>[#<variant>]]';
  if (!/^[1-9]\d*$/.test(args[0] ?? '') || !Number.isSafeInteger(Number(args[0])) ||
      !(args.length === 1 || (args.length === 3 && args[1] === '--model'))) throw new Error(usage);
  if (args.length === 1) return { number: Number(args[0]), model: envModel(env, 'ORCH_WORKER_MODEL') };
  const model = parseModel(args[2]);
  if (!model) throw new Error(usage);
  if (model.providerID === 'cursor' && model.variant) throw new Error('Cursor models do not accept #<variant>; put parameters inside the model ID.');
  return { number: Number(args[0]), model };
}
