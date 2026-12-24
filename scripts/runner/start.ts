import { envModel, parseModel, modelText, validateModelForm } from './models.ts';
import type { WorkerModel } from './models.ts';

export type Tier = 'T1' | 'T2' | 'T3';
export type StartArgs = { number: number; model?: WorkerModel; reason?: string };
export type StartChoice = { model: WorkerModel; tierModel: WorkerModel; reason?: string; record: boolean };
export type ResolveModel = (model: WorkerModel, name: string) => Promise<WorkerModel>;

const usage = 'Usage: start <Issue number> [--model <providerID>/<modelID>[#<variant>] --reason "<text>"]';
const reasonForm = 'start <N> --model <providerID>/<modelID>[#<variant>] --reason "<why the tier\'s model is not used and what the other model is for>"';

function validateArgModel(model: WorkerModel): WorkerModel {
  if (model.providerID === 'cursor' && model.variant) throw new Error('Cursor models do not accept #<variant>; put parameters inside the model ID.');
  return validateModelForm(model, '--model');
}

function parseModelArg(value: string): WorkerModel {
  const model = parseModel(value);
  if (!model) throw new Error(usage);
  if (model.providerID === 'cursor' && model.variant) throw new Error('Cursor models do not accept #<variant>; put parameters inside the model ID.');
  return validateModelForm(model, '--model', value);
}

export function parseStartArgs(args: string[], env?: Record<string, string | undefined>): StartArgs {
  if (!/^[1-9]\d*$/.test(args[0] ?? '') || !Number.isSafeInteger(Number(args[0]))) throw new Error(usage);
  const number = Number(args[0]);
  const rest = args.slice(1);
  if (rest.length === 0) return env ? { number, model: envModel(env, 'ORCH_WORKER_MODEL') } : { number };
  if (rest.length === 2 && rest[0] === '--model') return { number, model: parseModelArg(rest[1]) };
  if (rest.length === 4 && rest[0] === '--model' && rest[2] === '--reason') {
    const reason = rest[3].trim();
    return { number, model: parseModelArg(rest[1]), ...(reason ? { reason } : {}) };
  }
  throw new Error(usage);
}

const sameModel = (a: WorkerModel, b: WorkerModel) => a.providerID === b.providerID && a.id === b.id && a.variant === b.variant;

export async function resolveStartChoice(tier: Tier, args: StartArgs, env: Record<string, string | undefined>, resolve: ResolveModel): Promise<StartChoice> {
  const tierName = tier === 'T3' ? 'ORCH_WORKER_T3_MODEL' : 'ORCH_WORKER_MODEL';
  const tierModel = envModel(env, tierName);
  if (!args.model) return { model: await resolve(tierModel, tierName), tierModel, record: false };
  const argModel = validateArgModel(args.model);
  const reason = args.reason?.trim();
  if (reason) {
    // The reason explains the choice; no comparison needs the tier model resolved.
    return { model: await resolve(argModel, '--model'), tierModel, reason, record: true };
  }
  const shared = sameModel(argModel, tierModel);
  const model = await resolve(argModel, shared ? tierName : '--model');
  const resolvedTier = shared ? model : await resolve(tierModel, tierName);
  if (!sameModel(model, resolvedTier)) throw new Error(`A --model that differs from the tier's model needs a nonempty --reason. Usage: ${reasonForm}`);
  return { model, tierModel, record: false };
}

export function workerModelComment(choice: StartChoice): string {
  return `orch-worker-model\nmodel: ${modelText(choice.model)}\ntier-model: ${modelText(choice.tierModel)}\nreason: ${choice.reason ?? ''}`;
}
