export type WorkerModel = { providerID: string; id: string; variant?: string };
export type RunModelList = (file: string, args: string[], cwd?: string, input?: string, timeoutMs?: number) => Promise<string>;
// A catalog command that hangs must not hold a runner tick forever.
export const MODEL_LIST_TIMEOUT_MS = 30_000;

// `<providerID>/<modelID>[#<variant>]`. Every anthropic model runs through Claude Code;
// every cursor model through Cursor Agent; every other provider through OpenCode V2
// (docs/runner.md owns the rule). A model ID may name a version family with one `*`.
export function parseModel(text: string): WorkerModel | undefined {
  const match = /^([^\s/#]+)\/([^\s#]+)(?:#([^\s/#]+))?$/.exec(text);
  if (!match) return;
  return { providerID: match[1], id: match[2], ...(match[3] ? { variant: match[3] } : {}) };
}

// The text form of a model, as the env files and notices name it.
export const modelText = (model: WorkerModel) => `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ''}`;

// Validate the configured model form, including the family-pattern restrictions every
// role shares. An exact model ID is always valid; `*` is only a dotted-version family.
export function validateModelForm(model: WorkerModel, name: string, raw = modelText(model)): WorkerModel {
  if (model.providerID.includes('*') || model.variant?.includes('*')) {
    throw new Error(`${name}: * is only allowed in the model ID; got "${raw}".`);
  }
  const stars = model.id.split('*').length - 1;
  if (stars > 1) throw new Error(`${name}: the model ID accepts only one *; got "${raw}".`);
  if (stars === 1) {
    if (model.providerID === 'anthropic') {
      throw new Error(`${name}: anthropic/ models use an exact ID or the opus, sonnet and haiku aliases; * is refused; got "${raw}".`);
    }
    if (model.providerID === 'cursor' && model.id.startsWith('claude-')) {
      throw new Error(`${name}: cursor/claude- patterns are refused because Cursor names Claude versions with dashes; use an exact ID; got "${raw}".`);
    }
  }
  return model;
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
  return validateModelForm(model, name, value);
}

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
  return requireEnv(env, name).split(',').map(value => {
    const raw = value.trim();
    const model = parseModel(raw);
    if (!model) throw new Error(`${name} entries must be <providerID>/<modelID>[#<variant>]; got "${raw}".`);
    validateModelForm(model, name, raw);
    if (model.providerID === 'cursor' && model.id.includes('*')) {
      throw new Error(`${name}: cursor/ merge patterns are refused because merge agents stay V2; use an exact non-cursor model; got "${raw}".`);
    }
    return model;
  });
}

// The single validation of the tick variables, run before any side effect. It checks only
// the configured form and never reads a provider list.
export function tickModels(env: Record<string, string | undefined>) {
  envModel(env, 'ORCH_WORKER_FALLBACK_MODEL');
  envModel(env, 'ORCH_REVIEW_GPT_MODEL');
  envModel(env, 'ORCH_REVIEW_FALLBACK_MODEL');
  mergeModels(env);
  orchestratorFallbackModel(env);
}

const versionMatch = (patternId: string, candidateId: string): string | undefined => {
  const star = patternId.indexOf('*');
  if (star < 0) return;
  const prefix = patternId.slice(0, star), suffix = patternId.slice(star + 1);
  if (candidateId.length < prefix.length + suffix.length) return;
  if (!candidateId.startsWith(prefix) || !candidateId.endsWith(suffix)) return;
  const version = candidateId.slice(prefix.length, candidateId.length - suffix.length);
  return /^\d+(?:\.\d+)*$/.test(version) ? version : undefined;
};
const compareVersions = (a: string, b: string): number => {
  const av = a.split('.'), bv = b.split('.');
  for (let i = 0; i < Math.max(av.length, bv.length); i++) {
    const diff = Number(av[i] ?? 0) - Number(bv[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
};

async function listOpenCodeModels(run: RunModelList, cwd: string | undefined, name: string): Promise<string[]> {
  let output: string;
  try { output = await run('opencode2', ['models'], cwd, undefined, MODEL_LIST_TIMEOUT_MS); }
  catch (error: any) { throw new Error(`${name}: cannot read opencode2 models: ${error?.message ?? String(error)}`); }
  return output.split(/\r?\n/).map(line => line.trim()).filter(Boolean).flatMap(line => {
    const token = line.split(/\s+/)[0];
    return token.includes('/') ? [token] : [];
  });
}
async function listCursorModels(run: RunModelList, cwd: string | undefined, name: string): Promise<string[]> {
  let output: string;
  try { output = await run('cursor-agent', ['--list-models'], cwd, undefined, MODEL_LIST_TIMEOUT_MS); }
  catch (error: any) { throw new Error(`${name}: cannot read cursor-agent --list-models: ${error?.message ?? String(error)}`); }
  return output.split(/\r?\n/).flatMap(line => {
    const match = /^(\S+) - /.exec(line.trim());
    return match ? [match[1]] : [];
  });
}

// Resolve a family pattern against the provider's live list at launch. An exact model ID
// reads no list; `*` matches only a dotted number and the highest version wins.
export async function resolveModel(model: WorkerModel, name: string, run: RunModelList, cwd?: string): Promise<WorkerModel> {
  validateModelForm(model, name);
  if (!model.id.includes('*')) return model;
  const entries: { id: string; version: string }[] = [];
  if (model.providerID === 'cursor') {
    for (const id of await listCursorModels(run, cwd, name)) {
      const version = versionMatch(model.id, id);
      if (version !== undefined) entries.push({ id, version });
    }
  } else {
    for (const full of await listOpenCodeModels(run, cwd, name)) {
      const slash = full.indexOf('/');
      if (slash <= 0 || full.slice(0, slash) !== model.providerID) continue;
      const id = full.slice(slash + 1);
      const version = versionMatch(model.id, id);
      if (version !== undefined) entries.push({ id, version });
    }
  }
  let best: { id: string; version: string } | undefined;
  for (const entry of entries) {
    if (!best || compareVersions(entry.version, best.version) > 0) best = entry;
  }
  if (!best) {
    const source = model.providerID === 'cursor' ? 'cursor-agent --list-models' : 'opencode2 models';
    throw new Error(`${name}: no model matches "${modelText(model)}" in ${source}.`);
  }
  return { ...model, id: best.id };
}
