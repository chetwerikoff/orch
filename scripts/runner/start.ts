export type WorkerModel = { providerID: string; id: string; variant?: string };
export const defaultWorkerModel: WorkerModel = { providerID: 'openai', id: 'gpt-6.1-sol', variant: 'medium' };
export const defaultMergeModel: WorkerModel = { providerID: 'openai', id: 'gpt-6-luna', variant: 'medium' };

// <providerID>/<modelID>[#<variant>]; a model ID may contain further slashes.
export function parseModel(value: string): WorkerModel | undefined {
  const match = /^([^\s/#]+)\/([^\s#]+)(?:#([^\s/#]+))?$/.exec(value);
  return match ? { providerID: match[1], id: match[2], ...(match[3] ? { variant: match[3] } : {}) } : undefined;
}

export function parseStartArgs(args: string[]): { number: number; model: WorkerModel } {
  const usage = 'Usage: start <Issue number> [--model <providerID>/<modelID>[#<variant>]]';
  if (!/^[1-9]\d*$/.test(args[0] ?? '') || !Number.isSafeInteger(Number(args[0])) ||
      !(args.length === 1 || (args.length === 3 && args[1] === '--model'))) throw new Error(usage);
  if (args.length === 1) return { number: Number(args[0]), model: defaultWorkerModel };
  const model = parseModel(args[2]);
  if (!model) throw new Error(usage);
  if (model.providerID === 'cursor' && model.variant) throw new Error('Cursor models do not accept #<variant>; put parameters inside the model ID.');
  return { number: Number(args[0]), model };
}
