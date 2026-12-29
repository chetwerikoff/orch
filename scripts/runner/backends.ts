import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isOrchestratorSay, isRunnerPrompt, isSmokeStart, orchestratorStartID } from './decide.ts';
import type { LimitReset, Session, Request, Failure, WorkerMessage } from './decide.ts';
import type { Run } from './runtime.ts';
import { modelText } from './models.ts';
import type { WorkerModel } from './models.ts';

export type Wait = (ms: number) => Promise<unknown>;
export interface WorkerBackend {
  create(model: WorkerModel): Promise<void>;
  prompt(id: string, text: string): Promise<void>;
  // Like `prompt`, but reaches a worker that is in the middle of a turn.
  promptNow(id: string, text: string, wait?: Wait): Promise<void>;
  state(): Promise<Session>;
  pendingRequests(): Promise<Request[]>;
  hasMessage(id: string): Promise<boolean>;
  smokeStarted(number: number): Promise<boolean>;
  // Delivered messages in chronological order, reaching back at least to the newest runner prompt.
  messages(number: number): Promise<WorkerMessage[]>;
  // Completed compactions at or after `since`, or undefined when the backend cannot count them.
  compactions(since: number): Promise<number | undefined>;
  model(): Promise<string | undefined>;
  // Before a relaunch: stop an active worker and wait until it reads inactive,
  // else throw. An inactive worker is not touched.
  stop(wait?: Wait): Promise<void>;
}
type API = (operation: string, params?: Record<string, string>, body?: unknown, absentTags?: string[], timeoutMs?: number) => Promise<any>;
// A V2 usage limit is a failed idle whose error type is `provider.<...>limit...` or `provider.quota`,
// or whose `provider.`-prefixed error message reports exhausted credits (CommandCode's HTTP 400).
const providerErrorType = (type: unknown): type is string => typeof type === 'string' && type.startsWith('provider.');
export const v2UsageLimit = (type: unknown) => providerErrorType(type) && (type.includes('limit') || type === 'provider.quota');
// The failure of one idle message: undefined unless it is a failed idle.
export function idleFailure(m: any): Failure | undefined {
  if (m?.type !== 'idle' || m.outcome !== 'failed') return;
  const type = typeof m.error === 'string' ? m.error : m.error?.type;
  const message = typeof m.error === 'string' ? m.error : m.error?.message;
  const credits = providerErrorType(type) && typeof message === 'string' && /insufficient credits/i.test(message);
  return { reason: type ?? m.error?.message ?? 'unknown', limit: v2UsageLimit(type) || credits };
}
// OpenCode 2.5.1 resets a V2 session's variant to `default` when the TUI attaches
// shortly after terminal create returns; poll for that reset for about 10 seconds.
const TUI_ATTACH_POLL_MS = 250;
const TUI_ATTACH_POLLS = 40;
// The failure reason is on the newest message, not on `session.get`.
export async function lastFailure(api: API, sessionID: string): Promise<Failure | undefined> {
  return idleFailure((await api('session.message.list', { sessionID, limit: '1' })).data?.[0]);
}

export class V2Backend implements WorkerBackend {
  name: string;
  key: string;
  directory: string;
  api: API;
  active: boolean;
  constructor(name: string, key: string, directory: string, api: API, active = false) {
    this.name = name; this.key = key; this.directory = directory; this.api = api; this.active = active;
  }
  async create(model: WorkerModel) {
    await this.api('session.create', {}, { id: this.name, location: { directory: this.directory }, model });
  }
  async switchModel(model: WorkerModel) {
    await this.api('session.switchModel', { sessionID: this.name }, { model });
  }
  // Wait for the TUI's variant reset before switching so the runner's model is the last write.
  async switchModelAfterAttach(model: WorkerModel, wait: (ms: number) => Promise<unknown> = delay) {
    if (model.variant && model.variant !== 'default') {
      for (let attempt = 0; attempt < TUI_ATTACH_POLLS; attempt++) {
        const session = await this.get();
        if (!session || session.model?.variant === 'default') break;
        if (attempt + 1 < TUI_ATTACH_POLLS) await wait(TUI_ATTACH_POLL_MS);
      }
    }
    await this.switchModel(model);
  }
  async hasMessage(id: string) {
    if (await this.api('session.message.get', { sessionID: this.name, messageID: id }, undefined, ['MessageNotFoundError'])) return true;
    return (await this.api('session.inbox.list', { sessionID: this.name })).data.some((m: any) => m.id === id);
  }
  // `queue` waits for the end of the turn; `steer` lands before the next model call.
  async prompt(id: string, text: string, delivery: 'queue' | 'steer' = 'queue') {
    if (!await this.hasMessage(id)) await this.api('session.prompt', { sessionID: this.name }, { id, text, delivery });
  }
  async promptNow(id: string, text: string) { await this.prompt(id, text, 'steer'); }
  // The session record, or undefined when the session does not exist.
  async get() { return (await this.api('session.get', { sessionID: this.name }, undefined, ['SessionNotFoundError']))?.data; }
  // An orchestrator that never received its start instructions: no start message
  // and a first user message that is not a `say orchestrator`.
  async notStarted() {
    if (await this.hasMessage(orchestratorStartID(this.key))) return false;
    const first = (await this.api('session.message.list', { sessionID: this.name, type: 'user', order: 'asc', limit: '1' })).data[0]?.id;
    return !isOrchestratorSay(this.key, first);
  }
  async state() {
    const s = (await this.api('session.get', { sessionID: this.name })).data;
    const last = this.active ? undefined : (await this.api('session.message.list', { sessionID: this.name, limit: '1' })).data?.[0];
    const failure = this.active ? undefined : idleFailure(last);
    const outcome = s.outcome ?? (last?.type === 'idle' && typeof last.outcome === 'string' ? last.outcome : undefined);
    const metadata = s.metadata && typeof s.metadata === 'object' && !Array.isArray(s.metadata) ? s.metadata : undefined;
    return { id: s.id, active: this.active, created: s.time.created, idle: s.time.idle,
      ...(outcome ? { outcome } : {}), ...(last?.id ? { lastMessageId: last.id } : {}),
      ...(metadata ? { metadata } : {}), ...(failure ? { failure } : {}) };
  }
  // Record that the runner saw this stop once, bound to the tick and service generation.
  async markStopSeen(marker: string, metadata: Record<string, any> = {}, tick?: number, service?: string) {
    await this.api('session.update', { sessionID: this.name }, { metadata: {
      ...metadata, orchStop: marker,
      ...(tick === undefined ? {} : { orchStopTick: tick }),
      ...(service === undefined ? {} : { orchStopService: service }),
    } });
  }
  async clearStopSeen(metadata: Record<string, any> = {}) {
    const { orchStop, orchStopTick, orchStopService, ...rest } = metadata;
    await this.api('session.update', { sessionID: this.name }, { metadata: rest });
  }
  async pendingRequests() {
    const forms = (await this.api('session.form.list', { sessionID: this.name })).data;
    const permissions = (await this.api('session.permission.list', { sessionID: this.name })).data;
    return [...forms.map((r: any) => ({ id: r.id, session: this.name, text: `${r.title} ${JSON.stringify(r.fields)}` })),
      ...permissions.map((r: any) => ({ id: r.id, session: this.name, text: `${r.action} ${JSON.stringify(r.resources)} ${r.message ?? ''}` }))];
  }
  // Inbox entries are not delivered, so only the message list counts.
  async messages(number: number) {
    const messages: WorkerMessage[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.api('session.message.list', { sessionID: this.name, type: 'user', limit: '100', ...(cursor ? { cursor } : { order: 'desc' }) });
      for (const m of page.data) {
        messages.unshift({ id: m.id, ...(m.time?.created === undefined ? {} : { at: m.time.created }) });
        if (isRunnerPrompt(this.key, number, m.id)) return messages;
      }
      cursor = page.data.length === 100 ? page.cursor?.next : undefined;
    } while (cursor);
    return messages;
  }
  async compactions(since: number) {
    let count = 0;
    let cursor: string | undefined;
    do {
      const page = await this.api('session.message.list', { sessionID: this.name, type: 'compaction', limit: '100', ...(cursor ? { cursor } : { order: 'desc' }) });
      for (const m of page.data ?? []) {
        if (m.type !== 'compaction' || m.status !== 'completed') continue;
        const at = m.time?.created;
        if (typeof at !== 'number' || !Number.isFinite(at)) throw new Error(`Compaction message ${m.id ?? 'unknown'} has no creation time.`);
        if (at >= since) count++;
      }
      cursor = (page.data?.length ?? 0) === 100 ? page.cursor?.next : undefined;
    } while (cursor);
    return count;
  }
  async model() {
    const model = (await this.get())?.model;
    return model ? modelText(model) : undefined;
  }
  async stop(wait: Wait = delay) {
    // Every request gets only the time left, so a slow one cannot stretch the limit.
    const deadline = Date.now() + RELAUNCH_STOP_TIMEOUT_MS;
    const call = (operation: string, params?: Record<string, string>) => this.api(operation, params, undefined, [], Math.max(1, deadline - Date.now()));
    const running = async () => Boolean((await call('session.active')).data[this.name]);
    if (!await running()) return;
    await call('session.interrupt', { sessionID: this.name });
    // A queued message must not start a new turn in the replaced session.
    for (const m of (await call('session.inbox.list', { sessionID: this.name })).data) {
      await call('session.inbox.cancel', { sessionID: this.name, inboxID: m.id });
    }
    for (let elapsed = 0; await running(); elapsed += STOP_POLL_MS) {
      if (elapsed >= RELAUNCH_STOP_TIMEOUT_MS || Date.now() >= deadline) throw new Error(`Session ${this.name} is still active 60 seconds after the interrupt.`);
      await wait(STOP_POLL_MS);
    }
  }
  async smokeStarted(number: number) {
    if ((await this.api('session.inbox.list', { sessionID: this.name })).data.some((m: any) => isSmokeStart(this.key, number, m.id))) return true;
    let cursor: string | undefined;
    do {
      const page = await this.api('session.message.list', { sessionID: this.name, type: 'user', limit: '100', ...(cursor ? { cursor } : {}) });
      if (page.data.some((m: any) => isSmokeStart(this.key, number, m.id))) return true;
      cursor = page.data.length === 100 ? page.cursor?.next : undefined;
    } while (cursor);
    return false;
  }
}

const STOP_POLL_MS = 2000;
const STOP_TIMEOUT_MS = 2 * 60_000;
export const RELAUNCH_STOP_TIMEOUT_MS = 60_000;
// `is-active` already fails while a unit is `deactivating`, so only ActiveState
// proves its process exited. An absent unit reads `inactive`.
export async function unitStopped(run: Run, unit: string, timeoutMs?: number) {
  const state = (await run('systemctl', ['--user', 'show', '--property=ActiveState', '--value', unit], undefined, undefined, timeoutMs)).trim();
  return state === 'inactive' || state === 'failed';
}
// Stop one worker unit and wait until it is gone.
export async function stopUnit(run: Run, unit: string, wait: Wait = delay, timeoutMs = STOP_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  const left = () => Math.max(1, deadline - Date.now());
  await run('systemctl', ['--user', 'stop', '--no-block', unit], undefined, undefined, left());
  for (let elapsed = 0; ; elapsed += STOP_POLL_MS) {
    if (await unitStopped(run, unit, left())) return;
    if (elapsed >= timeoutMs || Date.now() >= deadline) throw new Error(`Timed out waiting ${timeoutMs / 1000} seconds for ${unit} to stop; nothing was sent.`);
    await wait(STOP_POLL_MS);
  }
}

// UUIDv5, DNS namespace. The session name is the stable, shared worker identity.
export function claudeUUID(name: string) {
  const hash = createHash('sha1').update(Buffer.from('6ba7b8109dad11d180b400c04fd430c8', 'hex')).update(name).digest();
  hash[6] = (hash[6] & 15) | 80; hash[8] = (hash[8] & 63) | 128;
  const h = hash.subarray(0, 16).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
export type Transcript = { entries: any[]; mtime: number; birthtime?: number };
export type ReadTranscript = (path: string) => Promise<Transcript | undefined>;
export const readTranscript: ReadTranscript = async path => {
  try {
    const text = await readFile(path, 'utf8');
    // A running process may not yet have finished the final JSONL record.
    const lines = text.split('\n');
    const entries = lines.flatMap((line, i) => {
      if (!line) return [];
      try { return [JSON.parse(line)]; } catch (error) { if (i === lines.length - 1) return []; throw error; }
    });
    const info = await stat(path);
    return { entries, mtime: info.mtimeMs, birthtime: info.birthtimeMs };
  } catch (error: any) { if (error.code === 'ENOENT') return undefined; throw error; }
};
export const workerModelLine = (prompt: string) => /^orch-worker-model: (.+)$/m.exec(prompt)?.[1];
const entryText = (e: any): string => typeof e.message?.content === 'string' ? e.message.content
  : (e.message?.content ?? []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n');
const apiEntries = (entries: any[] | undefined) => entries?.filter(e => e.type === 'assistant' || e.type === 'user');
const entryID = (e: any) => e.type === 'user' ? /^orch-msg: ([^\n]+)(?:\n|$)/.exec(entryText(e))?.[1] : undefined;
export const transcriptPath = (home: string | undefined, directory: string, uuid: string) =>
  join(home ?? homedir(), '.claude/projects', directory.replace(/[^A-Za-z0-9]/g, '-'), `${uuid}.jsonl`);
// A reset further than this from the limit entry (a weekly limit) is not waited for.
const maxLimitWait = 6 * 60 * 60_000;
// The reset of the usage limit a turn ended on, read from its last assistant/user entry.
function limitReset(entry: any): LimitReset | undefined {
  if (entry?.type !== 'assistant' || entry.isApiErrorMessage !== true || entry.error !== 'rate_limit') return;
  const at = entry.apiErrorParams?.rate_limit_info?.resetsAt * 1000;
  // A missing `resetsAt` or timestamp makes the difference NaN, which is not within the wait.
  if (!(at - Date.parse(entry.timestamp) <= maxLimitWait) || typeof entry.uuid !== 'string') return;
  return { at, entry: entry.uuid };
}
// `until` looks at the transcript as it stood at that time.
export function transcriptLimit(transcript: Transcript | undefined, until?: number): LimitReset | undefined {
  const entries = apiEntries(transcript?.entries);
  return limitReset((until === undefined ? entries : entries?.filter(e => Date.parse(e.timestamp) <= until))?.at(-1));
}

export class ClaudeBackend implements WorkerBackend {
  readonly uuid: string;
  readonly unit: string;
  readonly path: string;
  launchModel?: WorkerModel;
  name: string;
  key: string;
  directory: string;
  run: Run;
  read: ReadTranscript;
  // False for the orchestrator: nothing polls its `orch-ask:` lines.
  ask: boolean;
  constructor(name: string, key: string, directory: string, run: Run, read = readTranscript, home = homedir(), ask = true) {
    this.name = name; this.key = key; this.directory = directory; this.run = run; this.read = read; this.ask = ask;
    this.uuid = claudeUUID(name); this.unit = `orch-claude-${this.uuid}`;
    this.path = transcriptPath(home, directory, this.uuid);
  }
  async active() {
    try { return (await this.run('systemctl', ['--user', 'is-active', this.unit])).trim() === 'active'; }
    catch (error: any) {
      // is-active exits 3/4 for failed, absent and inactive units. Transport and
      // executable failures must not authorize a second writer.
      if (error.code !== undefined && error.code !== 3 && error.code !== 4) throw error;
      return false;
    }
  }
  async exists() { return Boolean(await this.read(this.path)) || await this.active(); }
  async create(model: WorkerModel) { this.launchModel = model; }
  async hasMessage(id: string) { return (await this.read(this.path))?.entries.some(e => entryID(e) === id) ?? false; }
  async smokeStarted(number: number) { return (await this.read(this.path))?.entries.some(e => isSmokeStart(this.key, number, entryID(e) ?? '')) ?? false; }
  async messages() {
    return ((await this.read(this.path))?.entries ?? []).flatMap(e => {
      const id = entryID(e), at = Date.parse(e.timestamp);
      return id ? [{ id, ...(Number.isFinite(at) ? { at } : {}) }] : [];
    });
  }
  async compactions(since: number) {
    const transcript = await this.read(this.path);
    if (!transcript) return undefined;
    let count = 0;
    for (const e of transcript.entries) {
      if (e?.type !== 'system' || e.subtype !== 'compact_boundary') continue;
      const at = Date.parse(e.timestamp);
      if (!Number.isFinite(at)) throw new Error(`Compaction boundary ${e.uuid ?? 'unknown'} has no timestamp.`);
      if (at >= since) count++;
    }
    return count;
  }
  async model() {
    const first = (await this.read(this.path))?.entries.find(e => e.type === 'user');
    return first ? workerModelLine(entryText(first)) : undefined;
  }
  async stop(wait?: Wait) {
    if (!await unitStopped(this.run, this.unit, RELAUNCH_STOP_TIMEOUT_MS)) await stopUnit(this.run, this.unit, wait, RELAUNCH_STOP_TIMEOUT_MS);
  }
  async state() {
    const t = await this.read(this.path);
    const first = t?.entries.find(e => e.type === 'user');
    const active = await this.active();
    // Metadata entries follow the API error, so the marker is the last assistant/user entry.
    const last = apiEntries(t?.entries)?.at(-1);
    const reset = limitReset(last);
    const failure = !active && last?.type === 'assistant' && last.isApiErrorMessage === true && typeof last.error === 'string'
      ? { reason: last.error, limit: last.error === 'rate_limit', ...(reset ? { reset } : {}) } : undefined;
    return { id: this.name, active, created: first ? Date.parse(first.timestamp) : Date.now(), idle: t?.mtime, ...(failure ? { failure } : {}) };
  }
  // The reset a stopped session waits for, or waited for and was not resumed after.
  async limit() {
    const reset = transcriptLimit(await this.read(this.path));
    return reset && !await this.active() ? reset : undefined;
  }
  // The reset of the limit that had ended the session's turn by `time`.
  async limitAt(time: number) { return transcriptLimit(await this.read(this.path), time); }
  async lastAssistantText(): Promise<string | undefined> {
    const last = apiEntries((await this.read(this.path))?.entries)?.at(-1);
    return last?.type === 'assistant' ? entryText(last) : undefined;
  }
  async pendingRequests() {
    if (await this.active()) return [];
    const last = apiEntries((await this.read(this.path))?.entries)?.at(-1);
    const line = last?.type === 'assistant' ? entryText(last).split('\n').find(l => {
      if (!l.startsWith('orch-ask:')) return false;
      const text = l.slice('orch-ask:'.length).trim().toLowerCase().replace(/^[\s.!,;:]+|[\s.!,;:]+$/g, '');
      return !['', 'none', 'n/a', 'no', 'nothing', '-'].includes(text);
    }) : undefined;
    return line ? [{ id: last.uuid, session: this.name, text: line }] : [];
  }
  async prompt(id: string, text: string) {
    if (await this.active()) throw new Error(`Claude worker ${this.name} is active; retry after ${this.unit} stops.`);
    if (await this.hasMessage(id)) return;
    const t = await this.read(this.path);
    const first = t?.entries.find(e => e.type === 'user');
    const saved = first && /^orch-worker-model: anthropic\/([^\s#]+)(?:#([^\s]+))?$/m.exec(entryText(first));
    const model = saved ? { providerID: 'anthropic', id: saved[1], variant: saved[2] } : this.launchModel;
    if (!model) throw new Error(`Missing orch-worker-model in ${this.path}; inspect the worker transcript.`);
    const instructions = t ? '' : `orch-worker-model: anthropic/${model.id}${model.variant ? `#${model.variant}` : ''}\n${this.ask ? 'When you need an answer, end your turn with a line orch-ask: <question>. Write this line only when you need an answer; otherwise omit it.\n' : ''}`;
    await this.run('systemd-run', ['--user', '--unit', this.unit, '--collect', '--expand-environment=no', '--setenv=PATH', '--working-directory', this.directory,
      'claude', '-p', t ? '--resume' : '--session-id', this.uuid, '--model', model.id, ...(model.variant ? ['--effort', model.variant] : []),
      '--permission-mode', 'bypassPermissions', '--output-format', 'stream-json', '--verbose', `orch-msg: ${id}\n${instructions}${text}`], this.directory);
  }
  async promptNow(id: string, text: string, wait?: Wait) {
    if (await this.active()) await stopUnit(this.run, this.unit, wait);
    await this.prompt(id, text);
  }
}
