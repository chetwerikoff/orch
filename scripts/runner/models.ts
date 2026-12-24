export type WorkerModel = { providerID: string; id: string; variant?: string };

// `<providerID>/<modelID>[#<variant>]`. Every anthropic model runs through Claude Code;
// every cursor model through Cursor Agent; every other provider through OpenCode V2
// (docs/runner.md owns the rule).
export function parseModel(text: string): WorkerModel | undefined {
  const match = /^([^\s/#]+)\/([^\s#]+)(?:#([^\s/#]+))?$/.exec(text);
  if (!match) return;
  return { providerID: match[1], id: match[2], ...(match[3] ? { variant: match[3] } : {}) };
}

// There are no model defaults in code: an unset or empty variable is an error.
export function requireEnv(env: Record<string, string | undefined>, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}; set it in the project env file (~/.config/orch/orch.env).`);
  return value;
}

export function envModel(env: Record<string, string | undefined>, name: string): WorkerModel {
  const value = requireEnv(env, name);
  const model = parseModel(value);
  if (!model) throw new Error(`${name} must be <providerID>/<modelID>[#<variant>]; got "${value}".`);
  if (model.providerID === 'cursor' && model.variant) throw new Error(`${name}: Cursor models do not accept #<variant>.`);
  return model;
}

// The text form of a model, as the env files and notices name it.
export const modelText = (model: WorkerModel) => `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ''}`;

// Unset or empty: no orchestrator fallback, and a usage limit only wakes the architect. A set
// value must be a V2 model: the runner switches the existing orchestrator session in place,
// which Claude Code and Cursor cannot join.
export function orchestratorFallbackModel(env: Record<string, string | undefined>): WorkerModel | undefined {
  const name = 'ORCH_ORCHESTRATOR_FALLBACK_MODEL';
  if (!env[name]?.trim()) return;
  const model = envModel(env, name);
  if (model.providerID === 'anthropic' || model.providerID === 'cursor') throw new Error(`${name} must be unset or <providerID>/<modelID>[#<variant>] with a V2 provider (not anthropic/ or cursor/); got "${env[name]?.trim()}".`);
  return model;
}

export function mergeModels(env: Record<string, string | undefined>): WorkerModel[] {
  const name = 'ORCH_MERGE_MODELS';
  const models = requireEnv(env, name).split(',').map(value => {
    const model = parseModel(value.trim());
    if (!model) throw new Error(`${name} entries must be <providerID>/<modelID>[#<variant>]; got "${value.trim()}".`);
    return model;
  });
  // The train adoption session uses the first entry and stays V2-only.
  if (models[0].providerID === 'anthropic') throw new Error(`${name}: the first entry cannot be anthropic/ (train adoption runs on OpenCode V2).`);
  return models;
}

// The single validation of the tick variables, run before any side effect.
export function tickModels(env: Record<string, string | undefined>) {
  requireEnv(env, 'ORCH_WORKER_FALLBACK_MODEL');
  envModel(env, 'ORCH_REVIEW_GPT_MODEL');
  envModel(env, 'ORCH_REVIEW_FALLBACK_MODEL');
  mergeModels(env);
  orchestratorFallbackModel(env);
}
