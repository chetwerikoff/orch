import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { readFile, lstat, mkdtemp, writeFile, unlink, rmdir, mkdir, stat, rename } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decide, noticeCandidates, shouldReadGitHub, messageID, resumePrompt, attemptSuffix, workerPromptID, specPromptID, specPlan, parseSpecEditorMessage, notice, queueNotice, trainCandidate, admissionBase, queueCandidates, orchestratorStartID, orchestratorWakeText, missingWindow, inAgeWindow, declineNeedsIssue, declinePromptID, reviewStatus, reviewMissingPromptID, stepOf, workerClocks, progressWake, progressMarker, progressWakeText } from './decide.ts';
import type { LimitReset, Facts, Session, Action, Decision, SpecState, DeclineWake, Stage, Predecessor, Landing } from './decide.ts';
import { parseComments, parseSpecComments, authorizedComment, escalatedSmokeReports, mergeReleases, ciFacts, tierOf, tierOfOptional, smokeNotApplicable, reviewerResult, specReviewerResult, isSpecEscalation, parseFindingsComments, parseDecisions, parseArchitectWakeBases, parseProgressWakes, predecessorNumbers, holdReason, unfenced } from './github.ts';
import type { Comment } from './github.ts';
import { parseOrigin, workerSession, workerPattern, mergePrefix, mergeSession, specSession, trainSession, orchPath, orchCli, shellWord } from './project.ts';
import type { Project } from './project.ts';
import { parseTrains, trainBranchName, trainIsRed } from './train.ts';
import type { TrainRef, TrainRefs } from './train.ts';
import { mergeModels, parseModel, tickModels, modelText, orchestratorFallbackModel, envModel, resolveModel as resolveModelWithList, validateModelForm } from './models.ts';
import type { WorkerModel } from './models.ts';
import { resolveStartChoice, workerModelComment } from './start.ts';
import type { StartArgs } from './start.ts';
import { V2Backend, ClaudeBackend, readTranscript, lastFailure, idleFailure, transcriptPath, transcriptLimit, unitStopped } from './backends.ts';
import type { WorkerBackend, ReadTranscript } from './backends.ts';
import { resolveArchitectTerminal } from './architect-terminal.ts';
import { CursorBackend, listChats } from './cursor.ts';
import { MERGE_STEPS, activeRun, mergeUnit, targetName, unitDescription } from './merge-run.ts';
import type { MergeTarget } from './merge-run.ts';
import { closePanes, listViewers, oneLine } from './panes.ts';
import type { ListViewers } from './panes.ts';
import type { ListChats } from './cursor.ts';

export type Run = (file: string, args: string[], cwd?: string, input?: string, timeoutMs?: number) => Promise<string>;
// systemd's own unit-failure record, e.g. `orch-claude.service: Failed with result 'exit-code'.`; its `Started …` record can quote the phrase in a prompt.
const UNIT_FAILED = /^\S+: Failed with result '[^']+'\.?$/;
const OPENCODE_SERVICE = 'opencode2-service';
const SERVICE_PROBE_WINDOW_MS = 60_000;
const SERVICE_PROBE_POLL_MS = 1000;
const SERVICE_RESTART_WAIT_MS = 60_000;
const SERVICE_RESTART_POLL_MS = 1000;
const SERVICE_STOP_WAIT_MS = 5_000;
const SERVICE_STOP_POLL_MS = 500;
const SERVICE_RECHECK_WINDOW_MS = 60_000;
const SERVICE_LOCK_WAIT_MS = 180_000;
const SERVICE_LOCK_POLL_MS = 250;
const SERVICE_LOCK_STALE_MS = 10 * 60_000;
const V2_CALL_TIMEOUT_MS = 10 * 60_000;
const V2_REVIEW_POLL_MS = 500;
type OpenCodeService = { id?: string; url: string; pid: number; version?: string; password?: string };
type V2Route = { method: string; path: string; pathParams: string[] };
// Connect-only routes to the registered service; no client health check can start or replace it.
const V2_ROUTES: Record<string, V2Route> = {
  'session.list': { method: 'GET', path: '/api/session', pathParams: [] },
  'session.active': { method: 'GET', path: '/api/session/active', pathParams: [] },
  'session.create': { method: 'POST', path: '/api/session', pathParams: [] },
  'session.get': { method: 'GET', path: '/api/session/:sessionID', pathParams: ['sessionID'] },
  'session.update': { method: 'PATCH', path: '/api/session/:sessionID', pathParams: ['sessionID'] },
  'session.switchModel': { method: 'POST', path: '/api/session/:sessionID/model', pathParams: ['sessionID'] },
  'session.prompt': { method: 'POST', path: '/api/session/:sessionID/prompt', pathParams: ['sessionID'] },
  'session.inbox.list': { method: 'GET', path: '/api/session/:sessionID/inbox', pathParams: ['sessionID'] },
  'session.inbox.cancel': { method: 'DELETE', path: '/api/session/:sessionID/inbox/:inboxID', pathParams: ['sessionID', 'inboxID'] },
  'session.interrupt': { method: 'POST', path: '/api/session/:sessionID/interrupt', pathParams: ['sessionID'] },
  'session.message.get': { method: 'GET', path: '/api/session/:sessionID/message/:messageID', pathParams: ['sessionID', 'messageID'] },
  'session.message.list': { method: 'GET', path: '/api/session/:sessionID/message', pathParams: ['sessionID'] },
  'session.form.list': { method: 'GET', path: '/api/session/:sessionID/form', pathParams: ['sessionID'] },
  'session.form.cancel': { method: 'DELETE', path: '/api/session/:sessionID/form/:formID', pathParams: ['sessionID', 'formID'] },
  'session.permission.list': { method: 'GET', path: '/api/session/:sessionID/permission', pathParams: ['sessionID'] },
  'session.permission.reply': { method: 'POST', path: '/api/session/:sessionID/permission/:requestID/reply', pathParams: ['sessionID', 'requestID'] },
  'experimental.session.wait': { method: 'POST', path: '/api/experimental/session/:sessionID/wait', pathParams: ['sessionID'] },
};
function openCodeStateHome(env: Record<string, string | undefined>): string {
  return env.XDG_STATE_HOME || join(env.HOME ?? homedir(), '.local', 'state');
}
function serviceHeaders(service: OpenCodeService): Record<string, string> {
  const headers: Record<string, string> = {};
  if (typeof service.password === 'string') headers.authorization = `Basic ${Buffer.from(`opencode:${service.password}`).toString('base64')}`;
  return headers;
}
// A stop marker is only valid for the next eligible tick: a scheduled tick may be
// preceded by an urgent tick, while an urgent tick must follow the previous minute.
function previousEligibleTick(markerTick: number, now: number): boolean {
  const current = Math.floor(now / 60_000);
  if (!Number.isFinite(markerTick) || markerTick >= current) return false;
  return current % 5 === 0 ? current - markerTick <= 5 : current - markerTick === 1;
}
function assistantText(messages: any[]): string {
  let output = '';
  for (const message of messages) {
    if (message?.type !== 'assistant') continue;
    for (const part of message.content ?? []) {
      if (part?.type !== 'text' || typeof part.text !== 'string') continue;
      const text = part.text.trim();
      if (text) output += `${text}\n`;
    }
  }
  return output;
}
// The service's own registration; the client uses the same file to find or replace it.
async function readOpenCodeService(env: Record<string, string | undefined>): Promise<OpenCodeService | undefined> {
  const stateHome = openCodeStateHome(env);
  try {
    const service = JSON.parse(await readFile(join(stateHome, 'opencode', 'service.json'), 'utf8'));
    if (!service || typeof service !== 'object' || typeof service.url !== 'string' || typeof service.pid !== 'number') return;
    return service;
  } catch { return; }
}
// Probe the registered V2 service directly, without the opencode2 client: the client
// starts or replaces a missing/hung service as its own child, which dies with the tick.
export async function probeOpenCodeService(env: Record<string, string | undefined>, timeoutMs = SERVICE_PROBE_WINDOW_MS): Promise<boolean> {
  const service = await readOpenCodeService(env);
  if (!service) return false;
  try {
    const response = await fetch(new URL('/api/info', service.url), { headers: serviceHeaders(service), signal: AbortSignal.timeout(Math.max(1, timeoutMs)) });
    if (!response.ok) return false;
    const info = await response.json();
    if (!info || typeof info !== 'object' || info.pid !== service.pid) return false;
    if (typeof service.version === 'string' && info.version !== service.version) return false;
    return true;
  } catch { return false; }
}
function servicePort(url: string): number | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.port) return Number(parsed.port);
    return parsed.protocol === 'https:' ? 443 : parsed.protocol === 'http:' ? 80 : undefined;
  } catch { return; }
}
export const runCommand: Run = (file, args, cwd, input, timeoutMs) => new Promise((resolve, reject) => {
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  const child = execFile(file, args, { cwd, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
    clearTimeout(timer);
    if (error) {
      if (timedOut) reject(Object.assign(new Error(`Command timed out after ${timeoutMs} ms: ${file} ${args.join(' ')}`), { stdout, stderr, killed: true }));
      else reject(Object.assign(error, { stdout, stderr }));
    } else resolve(stdout);
  });
  if (timeoutMs) timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
  child.stdin?.end(input);
});
export type Worktree = { path: string; branch?: string; head: string };
class OrchestratorBusy extends Error {
  constructor(noticeID: string) { super(`orchestrator busy ${noticeID}`); }
}
type ReviewLimit = () => Promise<LimitReset | undefined>;
type IssuePlan = { f: Facts; d: Decision; issue: any; tree?: Worktree; context?: unknown };
const isArchitectDecision = (comment: Comment) => authorizedComment(comment) && /^orch-architect-decision\r?(?:\n|$)/.test(comment.body ?? '');
function cursorReviewReply(raw: string): { text: string; session: string } {
  let data: any;
  try { data = JSON.parse(raw); } catch { throw new Error('cursor-agent returned invalid JSON'); }
  if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.is_error !== 'boolean') throw new Error('cursor-agent returned invalid review JSON');
  if (data.is_error) throw new Error(`cursor-agent reported is_error: ${typeof data.result === 'string' && data.result.trim() ? data.result : 'true'}`);
  if (typeof data.result !== 'string' || typeof data.session_id !== 'string' || !data.session_id) throw new Error('cursor-agent review JSON lacks result or session_id');
  return { text: data.result, session: data.session_id };
}
// Authorized architect decisions are part of the specification the reviewers receive.
function architectDecisionSection(comments: Comment[]): string {
  const decisions = comments.filter(isArchitectDecision).sort((a, b) => {
    const at = Date.parse(a.created_at ?? ''), bt = Date.parse(b.created_at ?? '');
    return (Number.isFinite(at) ? at : Infinity) - (Number.isFinite(bt) ? bt : Infinity);
  });
  if (!decisions.length) return 'Architect decisions (part of the specification):\nnone';
  const entries = decisions.map(c => `- created_at: ${c.created_at ?? 'unknown'}\n${c.body}`);
  return `Architect decisions (part of the specification):\n${entries.join('\n\n')}`;
}
type TrainTick = {
  dryRun: boolean; now: number; refs: TrainRefs; issues: any[]; localTrees: Worktree[];
  collected: IssuePlan[]; failedIssues: Set<number>; operator: string; operatorSessions: any[];
};
type FinishTick = { dryRun: boolean; scheduled: boolean; refs?: TrainRefs; localTrees: Worktree[]; operator: string; operatorSessions: any[] };
export function parseWorktrees(text: string): Worktree[] {
  return text.trim().split('\n\n').filter(Boolean).map(block => {
    const value = (key: string) => block.split('\n').find(l => l.startsWith(`${key} `))?.slice(key.length + 1);
    return { path: value('worktree')!, head: value('HEAD')!, branch: value('branch')?.replace('refs/heads/', '') };
  });
}
export class Runner {
  calls = 0;
  cwd: string;
  env: Record<string, string | undefined>;
  run: Run;
  print: (line: string) => void;
  workers = new Map<string, WorkerBackend>();
  readTranscript: ReadTranscript;
  listViewers: ListViewers = listViewers;
  listChats: ListChats;
  project?: Project;
  now: () => number = Date.now;
  wait: (ms: number) => Promise<unknown> = delay;
  kill: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => void = (pid, signal) => { process.kill(pid, signal); };
  serviceChecked = false;
  serviceError?: Error;
  servicePromise?: Promise<void>;
  serviceDryRun = false;
  apiTimeoutMs = V2_CALL_TIMEOUT_MS;
  // Per tick: the project's active merge run, and whether main has the merge steps.
  merging?: { issue?: number; train?: string };
  steps?: Promise<boolean>;
  main?: string; // origin's main as this tick listed it
  dryRun = false;
  constructor(cwd: string, env: Record<string, string | undefined>, run: Run = runCommand, print = console.log, read: ReadTranscript = readTranscript, list: ListChats = listChats) {
    this.cwd = cwd; this.env = env; this.run = run; this.print = print;
    this.readTranscript = read;
    this.listChats = list;
  }
  probeService(timeoutMs?: number) { return probeOpenCodeService(this.env, timeoutMs); }
  async serviceGeneration(): Promise<string> {
    const service = await readOpenCodeService(this.env);
    if (!service) return 'none';
    return service.id ?? `${service.pid}@${service.url}`;
  }
  async acquireServiceLock(): Promise<() => Promise<void>> {
    const lock = join(openCodeStateHome(this.env), 'opencode', 'service-recovery.lock');
    await mkdir(dirname(lock), { recursive: true });
    const deadline = this.now() + SERVICE_LOCK_WAIT_MS;
    for (;;) {
      try {
        await mkdir(lock);
        return async () => { await rmdir(lock).catch(() => {}); };
      } catch (error: any) {
        if (error?.code !== 'EEXIST') throw error;
        let stale = false;
        try {
          const info = await stat(lock);
          stale = Date.now() - info.mtimeMs > SERVICE_LOCK_STALE_MS;
        } catch {}
        if (stale) {
          const stalePath = `${lock}.stale-${process.pid}-${randomUUID()}`;
          try { await rename(lock, stalePath); await rmdir(stalePath).catch(() => {}); } catch {}
          continue;
        }
        if (this.now() >= deadline) throw new Error(`OpenCode service ${OPENCODE_SERVICE} recovery lock timed out after ${SERVICE_LOCK_WAIT_MS / 1000}s.`);
        await this.wait(Math.min(SERVICE_LOCK_POLL_MS, Math.max(1, deadline - this.now())));
      }
    }
  }
  async unitMainPid(): Promise<number | undefined> {
    try {
      const out = await this.run('systemctl', ['--user', 'show', '--property=MainPID', '--value', OPENCODE_SERVICE], this.cwd);
      const pid = Number(out.trim());
      return Number.isFinite(pid) ? pid : undefined;
    } catch { return undefined; }
  }
  async portOwnerPids(port: number): Promise<number[]> {
    let out: string;
    try { out = await this.run('ss', ['-ltnp'], this.cwd); }
    catch { return []; }
    const pids = new Set<number>();
    const portPattern = new RegExp(`:${port}(?:\\s|$)`);
    for (const line of out.split('\n')) {
      if (!portPattern.test(line)) continue;
      for (const match of line.matchAll(/pid=(\d+)/g)) pids.add(Number(match[1]));
    }
    return [...pids];
  }
  // A service started by a client outside the unit holds the port and blocks the unit
  // from starting. Stop only the registered PID, and only after confirming it owns the port.
  async stopOutsideService(service: OpenCodeService) {
    const port = servicePort(service.url);
    if (port === undefined) return;
    const mainPid = await this.unitMainPid();
    if (mainPid === undefined || mainPid === service.pid) return;
    if (!(await this.portOwnerPids(port)).includes(service.pid)) return;
    const signal = (sig: 'SIGTERM' | 'SIGKILL') => {
      try { this.kill(service.pid, sig); }
      catch (error: any) { if (error?.code !== 'ESRCH') throw error; }
    };
    signal('SIGTERM');
    for (let elapsed = 0; ; elapsed += SERVICE_STOP_POLL_MS) {
      if (!(await this.portOwnerPids(port)).includes(service.pid)) return;
      if (elapsed >= SERVICE_STOP_WAIT_MS) break;
      await this.wait(SERVICE_STOP_POLL_MS);
    }
    if (!(await this.portOwnerPids(port)).includes(service.pid)) return;
    signal('SIGKILL');
    for (let elapsed = 0; ; elapsed += SERVICE_STOP_POLL_MS) {
      if (!(await this.portOwnerPids(port)).includes(service.pid)) return;
      if (elapsed >= SERVICE_STOP_WAIT_MS) throw new Error(`OpenCode service ${OPENCODE_SERVICE} port ${port} is still held by PID ${service.pid} after stop.`);
      await this.wait(SERVICE_STOP_POLL_MS);
    }
  }
  // Before the first V2 call: probe without the client; restart the systemd unit once
  // if it does not answer, then wait a bounded time for it to answer. Recovery is
  // serialized per shared service and rechecks health inside that boundary.
  async ensureService(): Promise<void> {
    if (this.servicePromise) return this.servicePromise;
    if (this.serviceChecked) {
      if (this.serviceError) throw this.serviceError;
      return;
    }
    this.serviceChecked = true;
    this.servicePromise = this.checkService().catch((error: any) => {
      const message = error instanceof Error ? error.message : String(error);
      this.serviceError = message.includes(OPENCODE_SERVICE) ? (error instanceof Error ? error : new Error(message)) : new Error(`OpenCode service ${OPENCODE_SERVICE}: ${message}`);
      throw this.serviceError;
    });
    return this.servicePromise;
  }
  async checkService() {
    const deadline = this.now() + SERVICE_PROBE_WINDOW_MS;
    for (;;) {
      const remaining = deadline - this.now();
      if (await this.probeService(Math.max(1, remaining))) return;
      if (this.now() >= deadline) break;
      await this.wait(Math.min(SERVICE_PROBE_POLL_MS, deadline - this.now()));
    }
    if (this.serviceDryRun) throw new Error(`OpenCode service ${OPENCODE_SERVICE} did not answer; dry-run does not restart it.`);
    const release = await this.acquireServiceLock();
    try {
      const recheckDeadline = this.now() + SERVICE_RECHECK_WINDOW_MS;
      for (;;) {
        const remaining = recheckDeadline - this.now();
        if (await this.probeService(Math.max(1, remaining))) return;
        if (this.now() >= recheckDeadline) break;
        await this.wait(Math.min(SERVICE_PROBE_POLL_MS, recheckDeadline - this.now()));
      }
      const service = await readOpenCodeService(this.env);
      if (service) await this.stopOutsideService(service);
      try { await this.run('systemctl', ['--user', 'restart', OPENCODE_SERVICE], this.cwd); }
      catch (error: any) { throw new Error(`OpenCode service ${OPENCODE_SERVICE} restart failed: ${error.message}`); }
      const restartDeadline = this.now() + SERVICE_RESTART_WAIT_MS;
      for (;;) {
        const remaining = restartDeadline - this.now();
        if (await this.probeService(Math.max(1, remaining))) return;
        if (this.now() >= restartDeadline) throw new Error(`OpenCode service ${OPENCODE_SERVICE} did not answer within ${SERVICE_RESTART_WAIT_MS / 1000}s after restart.`);
        await this.wait(Math.min(SERVICE_RESTART_POLL_MS, restartDeadline - this.now()));
      }
    } finally { await release(); }
  }
  // A stopped V2 merge or train-adoption session with no recorded outcome may continue
  // by itself after a service restart. Record the first inactive observation in the
  // session metadata; only the next eligible tick with the same last message and
  // service generation confirms it.
  async stopHeld(session: Session, backend: WorkerBackend, dryRun: boolean, now: number): Promise<boolean> {
    if (session.outcome) return true;
    if (!(backend instanceof V2Backend)) return true;
    const marker = session.lastMessageId ?? 'none';
    const metadata = session.metadata && typeof session.metadata === 'object' && !Array.isArray(session.metadata) ? session.metadata : {};
    const generation = await this.serviceGeneration();
    const tick = Math.floor(now / 60_000);
    const sameTick = typeof metadata.orchStopTick === 'number' && previousEligibleTick(metadata.orchStopTick, now);
    if (metadata.orchStop === marker && metadata.orchStopService === generation && sameTick) return true;
    if (!dryRun) await backend.markStopSeen(marker, metadata, tick, generation);
    return false;
  }
  async clearStopSeen(session: Session, backend: WorkerBackend, dryRun: boolean) {
    if (dryRun || !(backend instanceof V2Backend)) return;
    const metadata = session.metadata && typeof session.metadata === 'object' && !Array.isArray(session.metadata) ? session.metadata : {};
    if (metadata.orchStop === undefined && metadata.orchStopTick === undefined && metadata.orchStopService === undefined) return;
    await backend.clearStopSeen(metadata);
  }
  // The repository of this checkout's origin; every command that touches GitHub or
  // names a session resolves it first.
  async identity(): Promise<Project> {
    if (this.project) return this.project;
    let url: string;
    try { url = await this.git(['remote', 'get-url', 'origin']); }
    catch (error: any) { throw new Error(`Configuration error: cannot read the origin remote of ${this.cwd}: ${error.message}`); }
    return this.project = parseOrigin(url);
  }
  get target(): Project {
    if (!this.project) throw new Error('Runner project identity is not resolved; call identity() first.');
    return this.project;
  }
  get slug() { return `${this.target.owner}/${this.target.repo}`; }
  get repos() { return `repos/${this.slug}`; }
  v2(id: string, directory = this.cwd, active = false) { return new V2Backend(id, this.target.key, directory, this.api.bind(this), active); }
  claude(id: string, directory: string, ask = true) { return new ClaudeBackend(id, this.target.key, directory, this.run, this.readTranscript, this.env.HOME, ask); }
  cursor(id: string, directory: string) { return new CursorBackend(id, this.target.key, directory, this.run, this.readTranscript, this.env.HOME, this.listChats, this.env.ORCH_ORCHESTRATOR_SESSION); }
  backend(id: string) { return this.workers.get(id) ?? this.v2(id); }
  resolveModel(model: WorkerModel, name: string) { return resolveModelWithList(model, name, this.run, this.cwd); }
  // Unset: V2 for tick and say. cursor/<model>: Cursor. anthropic/<model>[#effort]: Claude Code.
  // Any other provider: V2. A pattern keeps its provider until resolved at launch.
  orchestratorModel(): WorkerModel | undefined {
    const value = this.env.ORCH_ORCHESTRATOR_MODEL;
    if (value === undefined) return;
    const model = parseModel(value);
    if (!model || (model.providerID === 'cursor' && (model.variant || model.id.includes('/')))) {
      throw new Error('ORCH_ORCHESTRATOR_MODEL must be unset, cursor/<model>, anthropic/<model>[#effort], or <provider>/<model>[#variant].');
    }
    return validateModelForm(model, 'ORCH_ORCHESTRATOR_MODEL', value);
  }
  configureOrchestrator(directory: string) {
    const provider = this.orchestratorModel()?.providerID;
    if (provider !== 'cursor' && provider !== 'anthropic') return;
    const id = this.env.ORCH_ORCHESTRATOR_SESSION;
    if (!id) throw new Error('Missing ORCH_ORCHESTRATOR_SESSION; restore the orchestrator session.');
    // A Claude orchestrator stays unseeded here: only orchestrator-start creates its session.
    this.workers.set(id, provider === 'cursor' ? this.cursor(id, directory) : this.claude(id, directory, false));
  }
  async discover(number: number, directory: string, active: Record<string, any> = {}) {
    const { key } = await this.identity();
    const local = await this.sessions(directory);
    const pattern = workerPattern(key, number);
    const names = new Set<string>();
    for (const s of local.filter(s => pattern.test(s.id))) {
      names.add(s.id); this.workers.set(s.id, this.v2(s.id, directory, Boolean(active[s.id])));
    }
    for (const name of (await this.cursor('', directory).chats()).keys()) if (pattern.test(name)) {
      const cursor = this.cursor(name, directory);
      await cursor.chat(); // Refuse ambiguous identities before choosing any worker.
      names.add(name); this.workers.set(name, cursor);
    }
    for (let k = 1; ; k++) {
      const name = workerSession(key, number, k);
      const claude = this.claude(name, directory);
      if (await claude.exists()) { names.add(name); this.workers.set(name, claude); }
      else if (!names.has(name)) break;
    }
    return [...names].sort((a, b) => Number(pattern.exec(b)?.[1] ?? 1) - Number(pattern.exec(a)?.[1] ?? 1));
  }
  async git(args: string[], cwd = this.cwd) { return (await this.run('git', args, cwd)).trim(); }
  async gh(path: string, method = 'GET'): Promise<any> {
    this.calls++;
    return JSON.parse(await this.run('gh', ['api', '--method', method, path], this.cwd));
  }
  async writeGitHub(path: string, method: string, fields: Record<string, string | string[]>) {
    const args = ['api', '--method', method, path];
    for (const [key, value] of Object.entries(fields)) {
      if (Array.isArray(value)) for (const item of value) args.push('-f', `${key}[]=${item}`);
      else args.push('-f', `${key}=${value}`);
    }
    this.calls++;
    return JSON.parse(await this.run('gh', args, this.cwd));
  }
  async pages(path: string, key?: string): Promise<any[]> {
    const all: any[] = [];
    for (let page = 1; ; page++) {
      const response = await this.gh(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      const items = key ? response[key] : response;
      all.push(...items);
      if (items.length < 100) return all;
    }
  }
  async api(operation: string, params: Record<string, string> = {}, body?: unknown, absentTags: string[] = [], timeoutMs?: number): Promise<any> {
    await this.ensureService();
    try {
      return await this.v2Api(operation, params, body, timeoutMs);
    }
    catch (error: any) {
      let tag: string | undefined;
      try { tag = JSON.parse(error.stdout)._tag; } catch {}
      if (tag && absentTags.includes(tag)) return undefined;
      throw error;
    }
  }
  // Connect-only V2 transport: talk directly to the registered service. The opencode2
  // client is never used for runner calls, so it cannot start or replace the service.
  async v2Api(operation: string, params: Record<string, string> = {}, body?: unknown, timeoutMs = this.apiTimeoutMs): Promise<any> {
    const route = V2_ROUTES[operation];
    if (!route) throw new Error(`Unknown OpenCode API operation ${operation}.`);
    const service = await readOpenCodeService(this.env);
    if (!service) throw new Error(`OpenCode service ${OPENCODE_SERVICE} is not registered.`);
    let path = route.path;
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (route.pathParams.includes(key)) path = path.replace(`:${key}`, encodeURIComponent(value));
      else query.set(key, value);
    }
    const url = new URL(path, service.url);
    const search = query.toString();
    if (search) url.search = search;
    const headers = serviceHeaders(service);
    if (body !== undefined) headers['content-type'] = 'application/json';
    let response: Response;
    try {
      response = await fetch(url, { method: route.method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(Math.max(1, timeoutMs)) });
    } catch (error: any) {
      if (error?.name === 'TimeoutError' || error?.cause?.name === 'TimeoutError') {
        const timeoutError: any = new Error(`OpenCode API ${operation} timed out after ${timeoutMs}ms.`);
        timeoutError.timedOut = true;
        throw timeoutError;
      }
      throw new Error(`OpenCode API ${operation} failed: ${error?.message ?? String(error)}`);
    }
    let text: string;
    try {
      text = await response.text();
    } catch (error: any) {
      if (error?.name === 'TimeoutError' || error?.cause?.name === 'TimeoutError') {
        const timeoutError: any = new Error(`OpenCode API ${operation} timed out after ${timeoutMs}ms.`);
        timeoutError.timedOut = true;
        throw timeoutError;
      }
      throw new Error(`OpenCode API ${operation} failed: ${error?.message ?? String(error)}`);
    }
    if (!response.ok) {
      const error: any = new Error(`OpenCode API ${operation} failed: HTTP ${response.status}${text ? ` ${text}` : ''}`);
      error.stdout = text;
      error.status = response.status;
      throw error;
    }
    // Some mutations, such as session.switchModel, return 204 with no body.
    return text.trim() ? JSON.parse(text) : undefined;
  }
  async sessions(directory: string): Promise<any[]> {
    const all: any[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.api('session.list', { directory, limit: '100', ...(cursor ? { cursor } : { order: 'desc' }) });
      all.push(...page.data);
      cursor = page.data.length === 100 ? page.cursor?.next : undefined;
    } while (cursor);
    return all;
  }
  async hasMessage(sessionID: string | undefined, id: string): Promise<boolean> {
    if (!sessionID) return false;
    await this.identity();
    return this.backend(sessionID).hasMessage(id);
  }
  async remember(f: Facts, session: string | undefined, ids: string[]) {
    for (const id of ids) if (await this.hasMessage(session, id)) f.seen.push(id);
  }
  async smokeStarted(sessionID: string | undefined, number: number) {
    if (!sessionID) return false;
    await this.identity();
    return this.backend(sessionID).smokeStarted(number);
  }
  // The predecessors named by an Issue body, from live facts: those that have not landed,
  // and the merged PRs of the others.
  async predecessors(body: string | null): Promise<{ unlanded: Predecessor[]; landed: Landing[] }> {
    const { owner } = await this.identity();
    const unlanded: Predecessor[] = [], landed: Landing[] = [];
    for (const number of predecessorNumbers(body)) {
      const prs = await this.pages(`${this.repos}/pulls?state=all&head=${owner}:orch/${number}`);
      const merged = prs.filter(p => p.merged_at);
      if (merged.length) {
        landed.push(...merged.map(p => ({ number, head: p.head.sha, merge: p.merge_commit_sha })));
        continue;
      }
      const closed = (await this.gh(`${this.repos}/issues/${number}`)).state === 'closed';
      if (closed && !prs.length) continue;
      const ready = prs.find(p => p.state === 'open' && !p.draft);
      unlanded.push({ number, abandoned: closed && prs.every(p => p.state === 'closed'), ready: Boolean(ready), head: ready?.head.sha });
    }
    return { unlanded, landed };
  }
  // The base of a new worktree (docs/flow.md, Dependent Issues). `missing` names the landed
  // predecessors whose PR head the open predecessor's branch lacks.
  async admission({ unlanded, landed }: { unlanded: Predecessor[]; landed: Landing[] }): Promise<{ base?: string; missing: number[] }> {
    const base = admissionBase(unlanded);
    const missing = new Set<number>();
    if (base && unlanded.length) {
      for (const l of landed) {
        const { status } = await this.gh(`${this.repos}/compare/${l.head}...${unlanded[0].head}`);
        if (status !== 'ahead' && status !== 'identical') missing.add(l.number);
      }
    }
    return { base: missing.size ? undefined : base, missing: [...missing] };
  }
  async localFacts(number: number, tree: Worktree | undefined, now: number, active: Record<string, any>, operatorSessions: any[]): Promise<Facts> {
    const { key } = await this.identity();
    const f: Facts = { number, now, key, flow: orchPath('docs/flow.md'), tier: 'T2', requests: [], seen: [], ci: 'pending', reviews: [], smokes: [], statuses: {} };
    const workers = tree ? await this.discover(number, tree.path, active) : [];
    f.workerIDs = workers;
    f.workerFallback = this.env.ORCH_WORKER_FALLBACK_MODEL?.trim();
    const toSession = (s: any): Session => ({ id: s.id, active: Boolean(active[s.id]), created: s.time.created, idle: s.time.idle });
    if (workers[0]) f.worker = await this.backend(workers[0]).state();
    let stepUnreadable = false;
    if (f.worker?.active) {
      // Unreadable messages leave the step start unknown; the clocks then use worker creation.
      try { f.step = stepOf(key, number, await this.backend(f.worker.id).messages(number)); }
      catch (error: any) { stepUnreadable = true; this.print(`#${number} step start unreadable: ${error.message}`); }
    }
    if (tree) {
      const [head, time] = (await this.git(['show', '-s', '--format=%H %ct', 'HEAD'], tree.path)).split(' ');
      f.localHead = head; f.commitTime = Number(time) * 1000;
    }
    // Without the step-history cutoff, compactions from an earlier step could be counted.
    if (f.worker?.active && f.commitTime !== undefined && !stepUnreadable) {
      const since = Math.max(f.step?.prompt?.at ?? f.worker.created, f.commitTime);
      try { f.compactions = await this.backend(f.worker.id).compactions(since); }
      catch (error: any) { this.print(`#${number} compactions unreadable: ${error.message}`); }
    }
    const merges = operatorSessions.filter(s => s.id.startsWith(mergePrefix(key, number)));
    for (const s of [...(f.worker ? [f.worker] : []), ...merges.map(toSession)]) {
      f.requests.push(...await this.backend(s.id).pendingRequests());
    }
    const candidates = noticeCandidates(f);
    await this.remember(f, this.env.ORCH_ORCHESTRATOR_SESSION, candidates.map(n => n.id));
    return f;
  }
  async githubFacts(f: Facts, issue: any, operatorSessions: any[], operator = this.cwd, dryRun = true) {
    await this.identity();
    f.tier = tierOf(issue.body);
    f.smokeNotApplicable = smokeNotApplicable(issue.body);
    f.escalated = issue.labels.some((l: any) => l.name === 'orch:escalated');
    f.mergeGate = issue.labels.some((l: any) => l.name === 'orch:merge-gate');
    const candidate = await this.branchPR(f.number);
    const p = candidate && await this.gh(`${this.repos}/pulls/${candidate.number}`);
    if (p) f.pr = { number: p.number, head: p.head.sha, draft: p.draft, merged: Boolean(p.merged_at), behind: p.mergeable_state === 'behind', conflict: p.mergeable === false };
    // A non-draft PR is held by open predecessors; before that an idle worker may lack landed ones.
    const nonDraft = Boolean(p && !p.draft);
    const idle = Boolean(f.worker && !f.worker.active && f.localHead);
    if (!f.pr?.merged && (nonDraft || idle)) {
      try {
        const { unlanded, landed } = await this.predecessors(issue.body);
        if (nonDraft) f.unlanded = unlanded;
        else if (!unlanded.length) {
          const lacks = new Set<number>();
          for (const l of landed) {
            // A merge commit that is not in the local clone is missing from the branch.
            if (l.merge && !await this.contains(f.localHead!, l.merge)) lacks.add(l.number);
          }
          if (lacks.size) f.lacks = [...lacks].sort((a, b) => a - b);
        }
      } catch (error: any) {
        // A hold depends on this read; an idle worker's prompt and notices do not.
        if (nonDraft) throw error;
        this.print(`#${f.number} predecessors unreadable: ${error.message}`);
      }
      if (f.lacks) await this.remember(f, f.worker!.id, [workerPromptID(f, 'landed', f.lacks.join('-'))]);
    }
    if (!p) return;
    let attempts = await this.agentAttempts(mergeSession(f.key, f.number, p.head.sha), operator, operatorSessions);
    if (attempts.length && await this.mergeSteps()) attempts = await this.promptedAttempts(attempts, k => messageID(f.key, f.number, 'merge', attemptSuffix(p.head.sha, k)));
    if (this.merging?.issue === f.number && !f.pr.merged) f.merge = { id: mergeUnit(f.key), active: true, created: f.now };
    else if (attempts.length) {
      const backend = this.backend(attempts.at(-1)!);
      f.merge = await backend.state();
      f.mergeNext = Boolean(f.merge.failure?.limit) && attempts.length < mergeModels(this.env).length;
      if (f.merge.active) await this.clearStopSeen(f.merge, backend, dryRun);
      else f.merge.stopHeld = await this.stopHeld(f.merge, backend, dryRun, f.now);
      if (f.merge.stopHeld === false) f.requests = f.requests.filter(request => request.session !== f.merge!.id);
    }
    const comments = await this.pages(`${this.repos}/issues/${p.number}/comments`);
    Object.assign(f, parseComments(comments));
    f.findingsComments = parseFindingsComments(comments);
    const prDecisions = parseDecisions(comments);
    f.decisions = prDecisions;
    f.architectWakes = parseArchitectWakeBases(comments);
    if (f.mergeGate) {
      f.mergeReleases = mergeReleases(comments);
      await this.remember(f, this.env.ORCH_ORCHESTRATOR_SESSION, [messageID(f.number, 'held', p.head.sha)]);
    }
    if (f.smokes.some(s => s.result === 'BLOCKED')) {
      f.escalatedSmokeReports = escalatedSmokeReports(await this.pages(`${this.repos}/issues/${f.number}/comments`));
    }
    const checks = await this.pages(`${this.repos}/commits/${p.head.sha}/check-runs`, 'check_runs');
    const statuses = await this.pages(`${this.repos}/commits/${p.head.sha}/statuses`);
    Object.assign(f, ciFacts(checks, statuses));
    // GitHub has not finished calculating mergeability/required checks yet.
    if (f.ci === 'success' && p.mergeable === null) f.ci = 'pending';
    for (const s of statuses) if (!(s.context in f.statuses)) f.statuses[s.context] = s.state;
    const ids = ['ci', 'cidone', 'smoke_fix', 'smoke', 'base'].map(k => workerPromptID(f, k, p.head.sha));
    ids.push(...f.reviews.map(r => workerPromptID(f, `review_${r.round}`, r.head)));
    ids.push(...f.reviews.map(r => reviewMissingPromptID(f, r.round, r.head)));
    await this.remember(f, f.worker?.id, ids);
    if (declineNeedsIssue(f)) {
      const issueComments = await this.pages(`${this.repos}/issues/${f.number}/comments`);
      f.decisions = [...prDecisions, ...parseDecisions(issueComments)];
    }
    if (f.decisions.length) await this.remember(f, f.worker?.id, f.decisions.map(d => declinePromptID(f, d)));
    for (const id of f.workerIDs ?? []) if (await this.smokeStarted(id, f.number)) { f.smokeStarted = true; break; }
    return { pr: p, comments, checks, statuses };
  }
  async specFacts(issue: any, now: number, operator: string, comments?: any[]): Promise<Facts> {
    const { key } = await this.identity();
    const tier = tierOf(issue.body);
    const f: Facts = { number: issue.number, now, key, flow: orchPath('docs/flow.md'), tier, requests: [], seen: [], ci: 'pending', reviews: [], smokes: [], statuses: {} };
    if (tier === 'T1') {
      f.spec = { reviews: [], editors: [], lenses: [], round: 1 };
      return f;
    }
    const issueComments = comments ?? await this.pages(`${this.repos}/issues/${issue.number}/comments`);
    const spec = parseSpecComments(issueComments);
    const plan = specPlan(tier, spec);
    if (plan.kind === 'unit') {
      // A T2 round that started before its editor was dropped may still have one running (wait for it) or just finished (record it).
      let unit = tier === 'T2' && !spec.editors.some(e => e.round === plan.round)
        ? await this.specUnit(key, f.number, 'editor', plan.round, operator) : undefined;
      if (!unit?.active && parseSpecEditorMessage(unit?.final) === undefined) unit = await this.specUnit(key, f.number, plan.stage, plan.round, operator);
      f.spec = { ...spec, unit };
    } else f.spec = spec;
    return f;
  }
  async specUnit(key: string, number: number, stage: 'editor' | 'lens', round: number, operator: string) {
    const id = specSession(key, number, stage, round);
    const backend = this.claude(id, operator, false);
    this.workers.set(id, backend);
    const exists = await backend.exists();
    const active = exists ? await backend.active() : false;
    const final = exists ? await backend.lastAssistantText() : undefined;
    const limit = exists ? await backend.limit() : undefined;
    const attempt2 = exists && await backend.hasMessage(specPromptID(key, number, stage, round, 2));
    const unit: NonNullable<SpecState['unit']> = { id, stage, round, exists, active, attempt2 };
    if (final !== undefined) unit.final = final;
    if (limit) unit.limit = limit;
    return unit;
  }
  // The PR of an Issue's worker branch: the open one, else the merged one.
  async branchPR(number: number) {
    const prs = await this.pages(`${this.repos}/pulls?state=all&head=${this.target.owner}:orch/${number}`);
    return prs.find(p => p.state === 'open') ?? prs.find(p => p.merged_at);
  }
  // Attempts of one merge or train-adoption agent, oldest first: `<session>`, then `<session>_<k>`
  // (k >= 2), each on the backend its model selected.
  async agentAttempts(session: string, operator: string, operatorSessions: any[]) {
    const names: string[] = [];
    for (let k = 1; ; k++) {
      const name = attemptSuffix(session, k);
      const v2 = operatorSessions.find(s => s.id === name);
      if (v2) this.workers.set(name, this.v2(name, operator, Boolean(v2.active)));
      else {
        const claude = this.claude(name, operator);
        if (!await claude.exists()) return names;
        this.workers.set(name, claude);
      }
      names.push(name);
    }
  }
  // Without a last attempt that was created but never prompted (a crash between the two).
  async promptedAttempts(attempts: string[], message: (k: number) => string): Promise<string[]> {
    const last = attempts.at(-1);
    if (!last || await this.hasMessage(last, message(attempts.length)) || !(await this.stoppedSessions([last])).length) return attempts;
    return attempts.slice(0, -1);
  }
  async operatorSessions(operator: string): Promise<{ active: Record<string, any>; sessions: any[] }> {
    const active = (await this.api('session.active')).data;
    return { active, sessions: (await this.sessions(operator)).map(s => ({ ...s, active: Boolean(active[s.id]) })) };
  }
  // A project opts in to the scripted merge with this executable on main (docs/runner.md#merge-run).
  // Read at the live main: a stale tracking ref would choose the agent for a project that opted in.
  mergeSteps(): Promise<boolean> {
    return this.steps ??= (async () => {
      this.main ??= parseTrains(await this.git(['ls-remote', 'origin', 'refs/heads/main'])).main;
      if (!this.main) throw new Error('git ls-remote listed no refs/heads/main; inspect the remote before a merge.');
      let main = this.main;
      if (!await this.git(['cat-file', '-e', `${main}^{commit}`]).then(() => true, () => false)) {
        if (this.dryRun) {
          this.print(`merge steps unverified: main ${main} is not local; reading the last fetched main (dry-run)`);
          main = 'refs/remotes/origin/main';
        } else await this.git(['fetch', 'origin', 'main']);
      }
      return (await this.git(['ls-tree', '--full-tree', main, '--', MERGE_STEPS])).startsWith('100755 blob ');
    })();
  }
  // A running merge or train-adoption agent of this project. A Claude unit's description holds its prompt.
  async activeMergeAgent(): Promise<string | undefined> {
    const { key } = this.target;
    const session = new RegExp(`^ses_${key}_(?:\\d+_merge|train)_[0-9a-f]{7}(?:_\\d+)?$`);
    const v2 = Object.keys((await this.api('session.active')).data).find(id => session.test(id));
    if (v2) return v2;
    const message = new RegExp(`^msg_${key}_(?:\\d+_merge|0_train)_`);
    const units = await this.run('systemctl', ['--user', 'show', '--property=Id', '--property=ActiveState', '--property=Description', 'orch-claude-*']);
    for (const unit of units.split('\n\n')) {
      if (/^ActiveState=(?:inactive|failed)$/m.test(unit)) continue;
      const id = /orch-msg: ([A-Za-z0-9_]+)/.exec(unit)?.[1]; // the first one is the prompt's own line
      if (id && message.test(id)) return /^Id=(.*)$/m.exec(unit)?.[1] ?? id;
    }
  }
  // One run per project: its unit name is fixed, so systemd refuses a second one.
  async startMergeRun(target: MergeTarget, head: string, operator: string, dryRun: boolean) {
    const name = targetName(target), unit = mergeUnit(this.target.key);
    const busy = this.merging ? unit : await this.activeMergeAgent();
    if (busy) return this.print(`${name} merge run waits: ${busy} is active`);
    if (dryRun) return this.print(`${name} would start the merge run (dry-run)`);
    // cli.ts fills what is unset from orch.env, so the project's own values go along, by name only.
    const env = Object.keys(this.env).filter(k => this.env[k] !== undefined && (['PATH', 'ORCA_CLI_COMMAND', 'OPENCODE_DB'].includes(k) || k.startsWith('ORCH_')));
    try {
      await this.run('systemd-run', ['--user', '--unit', unit, '--collect', '--expand-environment=no', '--description', unitDescription(target), ...env.map(k => `--setenv=${k}`), '--working-directory', operator,
        process.execPath, orchCli(), 'merge-run', 'issue' in target ? String(target.issue) : target.train, head], this.cwd);
    } catch (error) {
      this.merging = await activeRun(this.run, this.target.key);
      if (!this.merging) throw error;
      return this.print(`${name} merge run waits: ${unit} is active`);
    }
    this.merging = target;
    this.print(`${name} merge run started: ${unit}`);
  }
  // Where the worker branch is now, locally and on origin.
  async branchHeads(number: number): Promise<{ local?: string; remote?: string }> {
    const ref = `refs/heads/orch/${number}`;
    const local = await this.git(['for-each-ref', '--format=%(objectname)', ref]);
    const remote = (await this.git(['ls-remote', 'origin', ref])).split('\n').map(line => line.split('\t')).find(([, name]) => name === ref)?.[0];
    return { ...(local ? { local } : {}), ...(remote ? { remote } : {}) };
  }
  // Something of a merged Issue is left to clean up. A branch that moved off the landed head is
  // preserved and does not count; with an unknown landed head every branch counts.
  async cleanupLeft(number: number, landed: string | undefined, trees: Worktree[]): Promise<boolean> {
    if (trees.some(t => t.branch === `orch/${number}`)) return true;
    const heads = Object.entries(await this.branchHeads(number));
    for (const [where, sha] of heads) if (landed && sha !== landed) this.print(`${where} branch orch/${number} preserved: it is at ${sha}, not at the landed head ${landed}`);
    return heads.some(([, sha]) => !landed || sha === landed);
  }
  // The second parent of the PR's merge commit; read from GitHub, because the commit may not be local.
  async landedHead(pr: any): Promise<string | undefined> {
    if (!pr.merge_commit_sha) return;
    const { parents } = await this.gh(`${this.repos}/commits/${pr.merge_commit_sha}`);
    return parents.length === 2 ? parents[1].sha : undefined;
  }
  async inLandedTrain(number: number, t: FinishTick): Promise<boolean> {
    for (const train of t.refs?.trains.filter(train => train.members.includes(number)) ?? []) {
      if (train.sha === t.refs!.main) return true;
      if (!t.dryRun) await this.git(['fetch', 'origin', 'main', `+refs/heads/${train.name}:refs/remotes/origin/${train.name}`]);
      try { if (await this.isAncestor(train.sha, t.refs!.main!)) return true; }
      catch (error) { if (!t.dryRun) throw error; return true; } // objects not local
    }
    return false;
  }
  // The sessions whose process is certainly gone, read now. A stopping unit still runs.
  async stoppedSessions(sessions: string[]): Promise<string[]> {
    let running: Record<string, any> | undefined;
    const stopped: string[] = [];
    for (const id of sessions) {
      const backend = this.backend(id);
      if (backend instanceof V2Backend) {
        running ??= (await this.api('session.active')).data as Record<string, any>;
        if (!running[id]) stopped.push(id);
      } else if (await unitStopped(this.run, backend instanceof CursorBackend ? await backend.unit() : (backend as ClaudeBackend).unit)) stopped.push(id);
    }
    return stopped;
  }
  // Closes the panes of those sessions that are stopped (docs/runner.md#panes). Never throws.
  async closeSessionPanes(sessions: string[], dryRun = false) {
    try {
      const targets = await Promise.all((await this.stoppedSessions(sessions)).map(async id => {
        const backend = this.backend(id);
        if (backend instanceof V2Backend) return { session: id };
        return { unit: backend instanceof CursorBackend ? await backend.unit() : (backend as ClaudeBackend).unit };
      }));
      if (targets.length) await closePanes(targets, { run: this.run, orca: () => this.orca(), print: this.print, cwd: this.cwd, list: this.listViewers }, dryRun);
    } catch (error) { this.print(`panes left open, activity of ${sessions.join(', ')} unreadable: ${oneLine(error)}`); }
  }
  // For a merged PR, orch:active means cleanup is still due: it stays while a merge run or the last
  // merge attempt runs, and with merge steps until nothing is left or an agent has stopped. Then the
  // attempts' panes close and it goes (docs/runner.md#panes).
  async finish(number: number, merged: any | undefined, t: FinishTick) {
    const { key } = this.target;
    if (merged && this.merging?.issue === number) return this.print(`#${number} keeps orch:active while ${mergeUnit(key)} runs`);
    const attempts = merged ? await this.agentAttempts(mergeSession(key, number, merged.head.sha), t.operator, t.operatorSessions) : [];
    const last = attempts.at(-1);
    if (last && !(await this.stoppedSessions([last])).length) return this.print(`#${number} keeps orch:active while merge session ${last} runs`);
    if (merged && await this.mergeSteps() && !await this.inLandedTrain(number, t)) {
      const prompted = await this.promptedAttempts(attempts, k => messageID(key, number, 'merge', attemptSuffix(merged.head.sha, k)));
      if (await this.runDue(prompted) && await this.cleanupLeft(number, await this.landedHead(merged), t.localTrees)) {
        if (t.scheduled) return this.startMergeRun({ issue: number }, merged.head.sha, t.operator, t.dryRun);
        return this.print(`#${number} keeps orch:active until a scheduled tick starts its merge run`);
      }
    }
    if (attempts.length) await this.closeSessionPanes(attempts, t.dryRun);
    if (!t.dryRun) await this.removeLabel(number, 'orch:active');
    return true;
  }
  // With merge steps a stopped agent has the last word, unless a usage limit stopped it and
  // ORCH_MERGE_MODELS has a next entry.
  async runDue(prompted: string[]): Promise<boolean> {
    if (!prompted.length) return true;
    const { failure } = await this.backend(prompted.at(-1)!).state();
    return Boolean(failure?.limit) && prompted.length < mergeModels(this.env).length;
  }
  async tick(dryRun: boolean, now = Date.now()) {
    this.dryRun = dryRun;
    tickModels(this.env);
    this.orchestratorModel();
    this.serviceChecked = false;
    this.serviceError = undefined;
    this.servicePromise = undefined;
    this.serviceDryRun = dryRun;
    const { key } = await this.identity();
    this.calls = 0;
    const failedIssues = new Set<number>();
    const failIssue = (number: number, error: unknown) => {
      if (error instanceof OrchestratorBusy) { this.print(`#${number} deferred: ${error.message}`); return; }
      failedIssues.add(number);
      this.print(`#${number} error: ${error instanceof Error ? error.message : String(error)}`);
    };
    const trees = parseWorktrees(await this.git(['worktree', 'list', '--porcelain']));
    const operator = trees.find(t => t.branch === 'main');
    if (!operator) throw new Error('No operator checkout on main; restore it before ticking.');
    this.configureOrchestrator(operator.path);
    const localTrees = trees.filter(t => /^orch\/\d+$/.test(t.branch ?? ''));
    const scheduled = Math.floor(now / 60_000) % 5 === 0;
    // Before every orchestrator notice: a limited orchestrator takes its resume first.
    try { await this.resumeOrchestrator(now, dryRun); }
    catch (error) { failIssue(0, error); }
    if (scheduled) {
      const escalated = await this.pages(`${this.repos}/issues?state=open&labels=orch%3Aescalated`);
      for (const issue of escalated.filter(i => !i.pull_request)) {
        try { await this.wakeEscalated(issue.number, now, dryRun, issue, operator.path); }
        catch (error) { failIssue(issue.number, error); }
      }
      try { await this.wakeOrchestrator(now, dryRun, error => failIssue(0, error)); }
      catch (error) { failIssue(0, error); }
    }
    // The run is read before the facts it changes: once it reads inactive, they show all it did.
    this.steps = undefined; this.main = undefined;
    this.merging = scheduled || localTrees.length ? await activeRun(this.run, key) : undefined;
    const { active, sessions: operatorSessions } = scheduled || localTrees.length ? await this.operatorSessions(operator.path) : { active: {}, sessions: [] };
    const issues = scheduled ? (await this.pages(`${this.repos}/issues?state=all&labels=orch%3Aactive`)).filter(i => !i.pull_request) : [];
    // Train branch names are the only train state; read them before any Issue refresh.
    const readRefs = async () => {
      const found = parseTrains(await this.run('git', ['ls-remote', 'origin', 'refs/heads/main', 'refs/heads/orch/train/*'], this.cwd));
      this.main = found.main;
      return found;
    };
    let refs = scheduled ? await readRefs() : undefined;
    const finishTick = (): FinishTick => ({ dryRun, scheduled, refs, localTrees, operator: operator.path, operatorSessions });
    // A closed Issue still labelled orch:active has only its cleanup left: no local facts are read for it.
    const closed = new Set<number>();
    for (const issue of issues.filter(i => i.state === 'closed')) {
      closed.add(issue.number);
      issues.splice(issues.indexOf(issue), 1);
      try {
        const pr = await this.branchPR(issue.number);
        const removed = await this.finish(issue.number, pr?.merged_at ? pr : undefined, finishTick());
        if (removed) this.print(`#${issue.number} closed: remove orch:active${dryRun ? ' (dry-run)' : ''}`);
      } catch (error) { failIssue(issue.number, error); }
    }
    const locals = new Map<number, Facts>();
    for (const tree of localTrees) {
      const number = Number(tree.branch!.split('/')[1]);
      if (closed.has(number)) continue;
      try { locals.set(number, await this.localFacts(number, tree, now, active, operatorSessions)); }
      catch (error) { failIssue(number, error); }
    }
    const urgent = !scheduled ? [...locals.values()].filter(f => shouldReadGitHub(f)) : [];
    if (urgent.length) refs = await readRefs();
    if (scheduled) {
      try {
        const activeCount = issues.filter(i => i.state === 'open').length;
        // Leave out the Issues `start` would refuse over an open predecessor. An abandoned one
        // stays listed, so that the refusal reaches the orchestrator by name.
        const ready = [];
        for (const issue of queueCandidates(await this.pages(`${this.repos}/issues?state=open&labels=orch%3Aready`))) {
          if (!localTrees.some(t => t.branch === `orch/${issue.number}`)) {
            try {
              const found = await this.predecessors(issue.body);
              if (!(await this.admission(found)).base && !found.unlanded.some(u => u.abandoned)) continue;
            } catch (error) { failIssue(issue.number, error); }
          }
          ready.push(issue);
        }
        const candidate = queueNotice(key, ready, activeCount, []);
        const seen = candidate.kind === 'notify' && await this.hasMessage(this.env.ORCH_ORCHESTRATOR_SESSION, candidate.id) ? [candidate.id] : [];
        const action = queueNotice(key, ready, activeCount, seen);
        if (action.kind === 'notify') {
          this.print(`#0 ${JSON.stringify(action)}${dryRun ? ' (dry-run)' : ''}`);
          if (!dryRun) await this.prompt(this.env.ORCH_ORCHESTRATOR_SESSION, action.id, action.text);
        }
      } catch (error) { failIssue(0, error); }
    }
    // Published but unadmitted Issues with a tier fence are the spec-review candidates.
    // One extra open-Issue list per scheduled tick; PRs are dropped.
    const candidateIssues: any[] = [], heldIssues: any[] = [];
    let openIssues: any[] | undefined;
    if (scheduled) {
      try {
        const open = await this.pages(`${this.repos}/issues?state=open`);
        openIssues = open;
        for (const issue of open) {
          if (issue.pull_request || issue.state !== 'open') continue;
          const labels = (issue.labels ?? []).map((l: any) => l.name ?? l);
          if (labels.some((name: string) => ['orch:ready', 'orch:active', 'orch:escalated'].includes(name))) continue;
          if (holdReason(issue.body) !== undefined) { heldIssues.push(issue); continue; }
          if (!tierOfOptional(issue.body ?? '')) continue;
          candidateIssues.push(issue);
        }
      } catch (error) { failIssue(0, error); }
    }
    if (!scheduled) for (const f of urgent) {
      try {
        const issue = await this.gh(`${this.repos}/issues/${f.number}`);
        // A closed Issue is left to the scheduled tick, which only removes its label.
        if (issue.state === 'open' && issue.labels.some((l: any) => l.name === 'orch:active')) issues.push(issue);
      } catch (error) { failIssue(f.number, error); }
    }
    // Scheduled ticks collect every Issue's facts and decisions before acting.
    const collected: IssuePlan[] = [];
    for (const issue of issues) {
      if (failedIssues.has(issue.number)) continue;
      try {
        const tree = localTrees.find(t => t.branch === `orch/${issue.number}`);
        const f = locals.get(issue.number) ?? await this.localFacts(issue.number, tree, now, active, operatorSessions);
        const context = await this.githubFacts(f, issue, operatorSessions, operator.path, dryRun);
        collected.push({ f, d: decide(f), issue, tree, context });
      } catch (error) { failIssue(issue.number, error); }
    }
    for (const issue of candidateIssues) {
      if (failedIssues.has(issue.number)) continue;
      try {
        const f = await this.specFacts(issue, now, operator.path);
        collected.push({ f, d: decide(f), issue });
      } catch (error) { failIssue(issue.number, error); }
    }
    const suppressed = new Set<number>();
    if (refs) {
      if (!scheduled) for (const train of refs.trains) for (const n of train.members) suppressed.add(n);
      else {
        const tickContext: TrainTick = { dryRun, now, refs, issues, localTrees, collected, failedIssues, operator: operator.path, operatorSessions };
        try { await this.evaluateTrains(tickContext, suppressed); }
        catch (error) {
          // A failed train evaluation must not unleash member merge/base actions:
          // every listed train's members stay suppressed until the next tick.
          for (const train of refs.trains) for (const n of train.members) suppressed.add(n);
          failIssue(0, error);
        }
      }
    }
    for (const { f, d: plan, issue, tree, context } of collected) {
      let d: Decision | undefined;
      try {
        // Train members get neither merge nor base while their train holds them.
        const base = plan.action.kind === 'prompt' && plan.action.id.startsWith(messageID(key, f.number, 'base', ''));
        const suppressedAction = suppressed.has(f.number) && (plan.action.kind === 'merge' || base);
        d = suppressedAction ? { stage: plan.stage, action: { kind: 'none' } } : plan;
        const waits = d.stage === 'HELD' && f.unlanded?.length ? ` waits for predecessor ${f.unlanded.map(u => `#${u.number}`).join(', ')}` : '';
        this.print(`#${f.number} ${d.stage} ${JSON.stringify(d.action)}${waits}${dryRun ? ' (dry-run)' : ''}`);
        if (dryRun && d.action.kind === 'escalate') {
          const n = notice(f.key, f.number, 'escalated', f.pr!.head, `${d.stage}: ${d.action.reason}`);
          if (!await this.hasMessage(this.env.ORCH_ORCHESTRATOR_SESSION, n.id)) this.print(JSON.stringify(n) + ' (dry-run)');
        }
        if (d.action.kind === 'finish') await this.finish(f.number, f.pr?.merged ? (context as any).pr : undefined, finishTick());
        else if (d.action.kind === 'merge' && await this.mergeSteps()) {
          if (scheduled) await this.startMergeRun({ issue: f.number }, f.pr!.head, operator.path, dryRun);
          else this.print(`#${f.number} merge run waits for a scheduled tick`);
        } else if (dryRun && d.action.kind === 'merge') {
          this.print(`#${f.number} would start the merge agent (dry-run)`);
          if (f.merge) await this.closeSessionPanes([f.merge.id], true);
        }
        else if (!dryRun) await this.execute(f, d, issue, tree, operator.path, context);
      } catch (error) { failIssue(f.number, error); }
      if (scheduled && d?.wake) {
        try {
          if (dryRun) await this.wakeArchitect(d.wake.text, true);
          else await this.executeWake(f, d.wake);
        } catch (error) { failIssue(f.number, error); }
      }
      // Independent of the Issue's action: a deferred orchestrator notice does not hold it.
      if (scheduled) {
        try { await this.wakeProgress(f, plan.stage, tree, openIssues, dryRun); }
        catch (error) { failIssue(f.number, error); }
      }
    }
    for (const issue of heldIssues) {
      try { await this.wakeHeld(issue, openIssues!, dryRun); }
      catch (error) { failIssue(issue.number, error); }
    }
    if (!issues.length && !candidateIssues.length && !failedIssues.size) this.print('No GitHub refresh due or no active Issues.');
    this.print(`GitHub REST calls: ${this.calls}`);
    return failedIssues.size === 0;
  }
  async wakeArchitect(text: string, dryRun: boolean) {
    this.print(`${text}${dryRun ? ' (dry-run)' : ''}`);
    if (dryRun) return;
    const configured = this.env.ORCH_ARCHITECT_TERMINAL;
    if (!configured) throw new Error('Missing ORCH_ARCHITECT_TERMINAL; architect must refresh ~/.config/orch/architect.env.');
    const terminal = await resolveArchitectTerminal(configured, this.cwd, this.orca(), this.run);
    const result = JSON.parse(await this.run(this.orca(), ['terminal', 'send', '--terminal', terminal, '--enter', '--json', '--text', text], this.cwd));
    if (result.ok !== true) throw new Error('Architect terminal send was not accepted; architect must refresh ORCH_ARCHITECT_TERMINAL.');
  }
  // The one wake for a held Issue whose dependencies all closed, once per dependency set.
  async wakeHeld(issue: any, openIssues: any[], dryRun: boolean) {
    const deps = predecessorNumbers(unfenced(issue.body)).sort((a, b) => a - b);
    if (!deps.length || openIssues.some(i => deps.includes(i.number))) return;
    const comments = `${this.repos}/issues/${issue.number}/comments`;
    const marker = `orch-held-wake\ndeps: ${deps.join(' ')}`;
    if ((await this.pages(comments)).some(c => authorizedComment(c) && c.body.trim().replace(/\r\n/g, '\n') === marker)) return;
    // Issue text goes to the architect's terminal only from an authorized author, as one short
    // line without control or shell-mode characters.
    const reason = authorizedComment(issue) ? holdReason(issue.body)!.replace(/[\s\x00-\x1f\x7f`!]+/g, ' ').trim().slice(0, 200) || 'none' : 'read it in the Issue (untrusted author)';
    await this.wakeArchitect(`orch-notify #${issue.number} held-released-deps ${deps.join(' ')}; held Issue #${issue.number}: dependencies closed, release it (delete the hold fence) or write in the fence why it still waits; reason: ${reason}`, dryRun);
    if (!dryRun) await this.writeGitHub(comments, 'POST', { body: marker });
  }
  async executeWake(f: Facts, wake: DeclineWake) {
    await this.wakeArchitect(wake.text, false);
    await this.writeGitHub(`${this.repos}/issues/${f.pr!.number}/comments`, 'POST', { body: wake.marker });
  }
  // The clock wake for a worker that runs long. The Issue marker is written only after
  // an accepted send, so delivery is at least once.
  async wakeProgress(f: Facts, stage: Stage, tree: Worktree | undefined, openIssues: any[] | undefined, dryRun: boolean) {
    if (!progressWake(f, [])) return;
    const comments = `${this.repos}/issues/${f.number}/comments`;
    const wake = progressWake(f, parseProgressWakes(await this.pages(comments)));
    if (!wake) return;
    const read = async <T>(fact: () => Promise<T>) => { try { return await fact(); } catch { return undefined; } };
    const backend = this.backend(f.worker!.id);
    const path = tree!.path;
    const git = (args: string[]) => this.git(['--no-optional-locks', ...args], path);
    const names = async (args: string[]) => (await git(args)).split('\0').filter(Boolean);
    const tracked = await read(() => names(['diff', '--name-only', '-z', 'HEAD']));
    const untracked = await read(() => names(['ls-files', '--others', '--exclude-standard', '-z']));
    const changed = tracked && untracked ? [...tracked, ...untracked] : undefined;
    const lines = await read(async () => {
      let total = (await git(['diff', '--numstat', 'HEAD'])).split('\n')
        .reduce((sum, line) => sum + line.split('\t').slice(0, 2).reduce((a, n) => a + (Number(n) || 0), 0), 0);
      for (const file of untracked!) total += await untrackedLines(join(path, file));
      return total;
    });
    const edited = changed && !changed.length ? 'none' as const : await read(async () => {
      const times = await Promise.all(changed!.map(file => lstat(join(path, file)).then(s => s.mtimeMs, error => {
        if (error.code === 'ENOENT') return undefined; // a deleted file has no edit time
        throw error;
      })));
      const known = times.filter(t => t !== undefined);
      return known.length ? Math.max(...known) : undefined;
    });
    const text = progressWakeText(f, {
      stage, cli: `node ${shellWord(orchCli())}`, lines, edited,
      model: await read(() => backend.model()),
      commits: await read(async () => Number(await git(['rev-list', '--count', '--first-parent', `--since=@${Math.floor(workerClocks(f)!.start / 1000)}`, 'HEAD']))),
      dependents: openIssues?.filter(i => !i.pull_request && predecessorNumbers(i.body).includes(f.number)).map(i => i.number),
    });
    await this.wakeArchitect(text, dryRun);
    if (!dryRun) await this.writeGitHub(comments, 'POST', { body: progressMarker(wake) });
  }
  specEscalationBody(a: Extract<Action, { kind: 'spec-escalate' }>) {
    return a.questions !== undefined
      ? `orch-escalation\nstage: SPEC\nround: ${a.round}\n${a.questions}`
      : `orch-escalation\nstage: SPEC\nround: ${a.round}\nreason: ${a.reason}`;
  }
  // Derive the SPEC escalation record from live facts when an interrupted run added the
  // label but not its comment.
  async expectedSpecEscalationBody(issue: any, comments: any[], now: number, operator: string): Promise<string | undefined> {
    const tier = tierOfOptional(issue?.body ?? '');
    if (!tier) return;
    const plan = specPlan(tier, parseSpecComments(comments));
    if (plan.kind === 'escalate') return this.specEscalationBody({ kind: 'spec-escalate', round: plan.round, questions: plan.text });
    if (plan.kind !== 'unit') return;
    const f = await this.specFacts(issue, now, operator, comments);
    const d = decide(f);
    return d.action.kind === 'spec-escalate' ? this.specEscalationBody(d.action) : undefined;
  }
  async wakeEscalated(number: number, now: number, dryRun: boolean, issue?: any, operator = this.cwd) {
    const events = await this.pages(`${this.repos}/issues/${number}/events`);
    const event = events.filter(e => e.event === 'labeled' && e.label?.name === 'orch:escalated').at(-1);
    if (!event) return;
    const since = events.slice(0, events.indexOf(event)).filter(e => e.event === 'unlabeled' && e.label?.name === 'orch:escalated').at(-1);
    const sinceAt = since ? Date.parse(since.created_at) : -Infinity;
    const labeledAt = Date.parse(event.created_at);
    const marker = `orch-architect-wake ${event.id}`;
    const comments = await this.pages(`${this.repos}/issues/${number}/comments`);
    let specEscalation = false;
    if (issue) {
      const expected = await this.expectedSpecEscalationBody(issue, comments, now, operator);
      if (expected) {
        specEscalation = true;
        if (!dryRun && !comments.some(c => authorizedComment(c) && c.body === expected)) {
          const posted = await this.writeGitHub(`${this.repos}/issues/${number}/comments`, 'POST', { body: expected });
          comments.push({ ...posted, ...(posted?.created_at ? {} : { created_at: new Date(now).toISOString() }) });
        }
      }
    }
    if (await this.resumeEscalated(number, labeledAt, comments, dryRun, specEscalation)) return;
    // The orchestrator's own escalation (an authorized orch-escalation comment since the previous
    // unlabel, posted just before or within the hour after the label) wakes at once; otherwise the
    // orchestrator gets an hour to settle it.
    const asked = comments.some(c => authorizedComment(c) && /^orch-escalation\r?\n/.test(c.body)
      && Date.parse(c.created_at) > sinceAt && Date.parse(c.created_at) <= labeledAt + 60 * 60_000);
    if (!asked && now - labeledAt <= 60 * 60_000) return;
    if (comments.some(c => authorizedComment(c) && c.body.trim() === marker)) return;
    const age = (now - labeledAt) / (60 * 60_000);
    await this.wakeArchitect(`orch-notify #${number} ${asked ? 'escalated' : 'escalated-stale'} ${event.id} ${age.toFixed(2)}h`, dryRun);
    if (!dryRun) await this.writeGitHub(`${this.repos}/issues/${number}/comments`, 'POST', { body: marker });
  }
  // An authorized architect decision or merge release newer than the latest `orch:escalated` label
  // resumes the Issue: the label flips and a pending worker ask is answered with the decision.
  // A SPEC escalation resumes without `orch:active`; the Issue is a spec candidate again and
  // starts lens round k+1.
  async resumeEscalated(number: number, labeledAt: number, comments: any[], dryRun: boolean, specOverride = false): Promise<boolean> {
    const { owner, key } = await this.identity();
    const escalations = comments.filter(c => authorizedComment(c) && /^orch-escalation\r?\n/.test(c.body));
    const spec = specOverride || (escalations.length > 0 && isSpecEscalation(escalations.at(-1).body));
    const pr = spec ? undefined : (await this.pages(`${this.repos}/pulls?state=open&head=${owner}:orch/${number}`))[0];
    const prComments = pr ? await this.pages(`${this.repos}/issues/${pr.number}/comments`) : [];
    const decision = [...comments, ...prComments].filter(c => authorizedComment(c) && Date.parse(c.created_at) > labeledAt
      && (spec ? /^orch-architect-decision\r?(\n|$)/ : /^orch-(architect-decision|merge-release)\r?(\n|$)/).test(c.body))
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at)).at(-1);
    if (!decision) return false;
    this.print(`#${number} escalation resolved by comment ${decision.id}${dryRun ? ' (dry-run)' : ''}`);
    if (dryRun) return true;
    if (spec) {
      await this.removeLabel(number, 'orch:escalated');
      return true;
    }
    const tree = parseWorktrees(await this.git(['worktree', 'list', '--porcelain'])).find(t => t.branch === `orch/${number}`);
    const [worker] = tree ? await this.discover(number, tree.path) : [];
    if (worker && (await this.backend(worker).pendingRequests()).length) {
      const text = `Architect decision on your question (comment ${decision.id}):\n${decision.body.split(/\r?\n/).slice(1).join('\n')}\nResume.`;
      await this.prompt(worker, messageID(key, number, 'decision', decision.id), text);
    }
    // Add before removing: an interruption between the two leaves the Issue escalated, so the next tick retries.
    await this.writeGitHub(`${this.repos}/issues/${number}/labels`, 'POST', { labels: ['orch:active'] });
    await this.removeLabel(number, 'orch:escalated');
    return true;
  }
  // Health of the configured orchestrator: `missing` is evaluated first and, while it
  // holds, no other orchestrator read runs.
  async wakeOrchestrator(now: number, dryRun: boolean, fail: (error: unknown) => void) {
    const session = this.env.ORCH_ORCHESTRATOR_SESSION;
    if (!session) throw new Error('Missing ORCH_ORCHESTRATOR_SESSION; restore the orchestrator session.');
    const backend = this.backend(session);
    const record = backend instanceof V2Backend ? await backend.get() : backend instanceof ClaudeBackend ? await backend.exists() : await (backend as CursorBackend).chat();
    if (!record) {
      if (missingWindow(now)) await this.wakeArchitect(orchestratorWakeText({ kind: 'missing', session }), dryRun);
      throw new Error(`Orchestrator session ${session} does not exist; run orchestrator-start.`);
    }
    await this.wakeOrchestratorFailures(now, dryRun, fail, backend instanceof V2Backend ? record : undefined);
    if (!(backend instanceof V2Backend)) return;
    const wake = async (check: () => Promise<Parameters<typeof orchestratorWakeText>[0] | undefined>) => {
      try {
        const w = await check();
        if (w) await this.wakeArchitect(orchestratorWakeText(w), dryRun);
      } catch (error) { fail(error); }
    };
    await wake(async () => inAgeWindow(now - record.time.created, 5) && await backend.notStarted() ? { kind: 'not-started', session } : undefined);
    await wake(async () => {
      const queued = (await this.api('session.inbox.list', { sessionID: session })).data.filter((m: any) => m.time?.created !== undefined);
      const oldest = queued.reduce((a: any, b: any) => !a || b.time.created < a.time.created ? b : a, undefined);
      return oldest && inAgeWindow(now - oldest.time.created, 15) ? { kind: 'stale', session, entry: oldest.id } : undefined;
    });
  }
  // Every tick: a Claude orchestrator whose usage limit has reset is resumed once.
  async resumeOrchestrator(now: number, dryRun: boolean) {
    const id = this.env.ORCH_ORCHESTRATOR_SESSION;
    const backend = id ? this.backend(id) : undefined;
    if (!(backend instanceof ClaudeBackend)) return;
    const reset = await backend.limit();
    if (!reset || now < reset.at) return;
    const resume = resumePrompt(this.target.key, 0, reset.entry);
    this.print(`#0 resume orchestrator after a usage limit ${resume.id}${dryRun ? ' (dry-run)' : ''}`);
    if (!dryRun) await backend.prompt(resume.id, resume.text);
  }
  // `record` is the V2 session read by wakeOrchestrator; its model decides a fallback switch.
  async wakeOrchestratorFailures(now: number, dryRun: boolean, fail: (error: unknown) => void, record?: { model?: WorkerModel }) {
    const sessionID = this.env.ORCH_ORCHESTRATOR_SESSION;
    if (!sessionID) throw new Error('Missing ORCH_ORCHESTRATOR_SESSION; restore the orchestrator session.');
    const end = Math.floor(now / 60_000) * 60_000;
    const backend = this.backend(sessionID);
    if (backend instanceof CursorBackend || backend instanceof ClaudeBackend) {
      const unit = backend instanceof CursorBackend ? await backend.unit() : backend.unit;
      const journal = await this.run('journalctl', ['--user', '-u', unit, '--since', `@${(end - 5 * 60_000) / 1000}`, '--until', `@${end / 1000}`, '-o', 'json']);
      for (const line of journal.split('\n').filter(Boolean)) {
        const entry = JSON.parse(line);
        const time = Number(entry.__REALTIME_TIMESTAMP) / 1000;
        // Only systemd's own unit record counts; the service's stdout (stream-json) shares this journal.
        if (entry.SYSLOG_IDENTIFIER !== 'systemd' || !UNIT_FAILED.test(entry.MESSAGE ?? '') || !Number.isFinite(time) || time < end - 5 * 60_000 || time >= end) continue;
        const reset = backend instanceof ClaudeBackend ? await backend.limitAt(time) : undefined;
        if (reset) {
          this.print(`#0 orchestrator turn ended on a usage limit (rate_limit); limit resets ${new Date(reset.at).toISOString()}; no architect wake`);
          continue;
        }
        try { await this.wakeArchitect(`orch-notify #0 orchestrator-failed ${entry.__REALTIME_TIMESTAMP} ${entry.MESSAGE.slice(0, 200)}`, dryRun); }
        catch (error) { fail(error); }
      }
      return;
    }
    const messages = await this.api('session.message.list', { sessionID, type: 'idle', order: 'desc', limit: '100' });
    // Several limit failures share one window and one switch: once the session is on the
    // fallback, the later ones get the plain notice.
    let current = record?.model;
    for (const message of messages.data) {
      if (message.type !== 'idle' || message.outcome !== 'failed' || message.time.created < end - 5 * 60_000 || message.time.created >= end) continue;
      const error = message.error == null ? '' : ` ${String(typeof message.error === 'string' ? message.error : message.error.message ?? JSON.stringify(message.error)).slice(0, 200)}`;
      let switched = '';
      const failure = idleFailure(message);
      if (failure?.limit) {
        try {
          const fallback = await this.orchestratorFallbackSwitch(backend as V2Backend, current, failure.reason, dryRun);
          if (fallback) {
            current = fallback;
            switched = `; switched to ${modelText(fallback)}`;
            if (!dryRun) await this.say('orchestrator', `The runner switched this session to ${modelText(fallback)} after your last turn failed on a provider usage limit (${failure.reason}); redo the pending runner notices.`, now);
          }
        } catch (error) { fail(error); }
      }
      try { await this.wakeArchitect(`orch-notify #0 orchestrator-failed ${message.id}${error}${switched}`, dryRun); }
      catch (error) { fail(error); }
    }
  }
  // After a usage limit on the V2 orchestrator: ORCH_ORCHESTRATOR_FALLBACK_MODEL when it is set
  // and is not already the session's model (a variant alone is the same model), otherwise
  // undefined and the plain orchestrator-failed notice stands. A dry run only prints the switch.
  async orchestratorFallbackSwitch(backend: V2Backend, current: WorkerModel | undefined, reason: string, dryRun: boolean): Promise<WorkerModel | undefined> {
    const configured = orchestratorFallbackModel(this.env);
    if (!configured) return;
    const fallback = await this.resolveModel(configured, 'ORCH_ORCHESTRATOR_FALLBACK_MODEL');
    if (current?.providerID === fallback.providerID && current.id === fallback.id) return;
    this.print(`#0 orchestrator usage limit ${reason}; ${dryRun ? 'would switch' : 'switching'} ${backend.name} to ${modelText(fallback)}${dryRun ? ' (dry-run)' : ''}`);
    if (!dryRun) await backend.switchModel(fallback);
    return fallback;
  }
  // Classify, land, clean, and build trains on a scheduled tick. Members of a current
  // non-red train or a landed train get no merge/base action this tick.
  async evaluateTrains(t: TrainTick, suppressed: Set<number>) {
    if (!t.refs.main) throw new Error('git ls-remote listed no refs/heads/main; inspect the remote before handling trains.');
    if (!t.dryRun && t.refs.trains.length) await this.git(['fetch', 'origin', 'main', '+refs/heads/orch/train/*:refs/remotes/origin/orch/train/*']);
    const factsOf = new Map(t.collected.map(c => [c.f.number, c.f]));
    let open = false;    // a current train exists (red or not)
    let blocked = false; // a train could not be classified this tick
    for (const train of [...t.refs.trains].sort((a, b) => a.name.localeCompare(b.name))) {
      try {
        if (train.members.some(n => t.failedIssues.has(n))) {
          // A member's facts failed: no landing, no deletion, members stay suppressed.
          for (const n of train.members) suppressed.add(n);
          blocked = true;
          this.print(`train ${train.name} unclassified: member facts failed this tick`);
          continue;
        }
        let landed = false, base: string | undefined, chain: { base: string; heads: Map<number, string> } | undefined;
        try {
          landed = train.sha === t.refs.main || await this.isAncestor(train.sha, t.refs.main);
          if (landed) chain = await this.trainChain(train);
          else base = await this.trainBase(train, factsOf, t.refs.main);
        } catch (error) {
          if (!t.dryRun) throw error;
          for (const n of train.members) suppressed.add(n);
          blocked = true;
          this.print(`train ${train.name} unverified: needed objects are not local (dry-run)`);
          continue;
        }
        if (landed) {
          // Suppression holds only while the member's PR head is still the head the
          // train landed; a drifted head resumes the per-PR path so merged_at can appear.
          for (const n of train.members) {
            const f = factsOf.get(n);
            if (!chain || !f?.pr || f.pr.head === chain.heads.get(n)) suppressed.add(n);
          }
          this.print(`train ${train.name} landed`);
          await this.landedTrain(train, t);
          continue;
        }
        if (!base) {
          this.print(`train ${train.name} stale; would delete${t.dryRun ? ' (dry-run)' : ''}`);
          if (!t.dryRun) await this.deleteTrain(train.name, 'stale');
          continue;
        }
        open = true;
        const ci = await this.trainCI(train.sha);
        const commitTime = await this.trainCommitTime(train.sha);
        if (trainIsRed(ci.ci, commitTime, t.now)) {
          const facts = ci.ci === 'failure' ? (ci.ciFailures ?? []).join('; ') || 'failed checks'
            : `no green CI ${Math.round((t.now - commitTime) / 60_000)} minutes after the train commit`;
          this.print(`train ${train.name} red: ${facts}`);
          const n = notice(this.target.key, 0, 'train-red', train.sha.slice(0, 7), `${train.name}: ${facts}`);
          if (!t.dryRun) await this.prompt(this.env.ORCH_ORCHESTRATOR_SESSION, n.id, n.text);
          else if (!await this.hasMessage(this.env.ORCH_ORCHESTRATOR_SESSION, n.id)) this.print(JSON.stringify(n) + ' (dry-run)');
          continue;
        }
        for (const n of train.members) suppressed.add(n);
        if (ci.ci !== 'success') {
          this.print(`train ${train.name} current; CI pending`);
          continue;
        }
        this.print(`train ${train.name} green; ${t.dryRun ? 'would land on main (dry-run)' : 'landing on main'}`);
        // A main move during landing deletes the train; the next scheduled tick rebuilds.
        if (!t.dryRun && await this.landTrain(train, base, t)) blocked = true;
      } catch (error) {
        for (const n of train.members) suppressed.add(n);
        throw error;
      }
    }
    if (blocked || open) return;
    await this.buildTrain(t, suppressed);
  }

  // The train's first-parent chain when it is well-formed: exactly one two-parent
  // merge commit per member back to the base, second parents in member order.
  async trainChain(train: TrainRef): Promise<{ base: string; heads: Map<number, string> } | undefined> {
    const lines = (await this.run('git', ['log', '--first-parent', `--max-count=${train.members.length + 1}`, '--format=%H %P', train.sha], this.cwd))
      .trim().split('\n').filter(Boolean).map(line => line.split(' '));
    if (lines.length !== train.members.length + 1) return;
    const heads = new Map<number, string>();
    const order = [...train.members].reverse(); // the tip is the last member merged
    for (let i = 0; i < order.length; i++) {
      const [, p1, p2, ...extra] = lines[i];
      if (extra.length || !p1 || !p2 || heads.has(order[i])) return;
      heads.set(order[i], p2);
    }
    return { base: lines.at(-1)![0], heads };
  }

  // The base SHA when the train is current: origin/main equals its base, each
  // member's PR head still equals its landed head, and every member is still a
  // candidate on this tick.
  async trainBase(train: TrainRef, factsOf: Map<number, Facts>, main: string): Promise<string | undefined> {
    const chain = await this.trainChain(train);
    if (!chain || chain.base !== main) return;
    if (!train.members.every(n => factsOf.get(n)?.pr?.head === chain.heads.get(n))) return;
    if (!train.members.every(n => { const f = factsOf.get(n); return f !== undefined && trainCandidate(f); })) return;
    return chain.base;
  }

  async isAncestor(a: string, b: string): Promise<boolean> {
    try { await this.run('git', ['merge-base', '--is-ancestor', a, b], this.cwd); return true; }
    catch (error: any) { if (error.code === 1) return false; throw error; }
  }

  // As isAncestor, but a commit that the local clone does not have is not contained.
  async contains(head: string, commit: string): Promise<boolean> {
    return this.isAncestor(commit, head).catch(error => { if (error.code === 128) return false; throw error; });
  }

  async trainCI(sha: string): Promise<Pick<Facts, 'ci' | 'ciFailures'>> {
    const checks = await this.pages(`${this.repos}/commits/${sha}/check-runs`, 'check_runs');
    return ciFacts(checks, []);
  }

  async trainCommitTime(sha: string): Promise<number> {
    return Number(await this.git(['show', '-s', '--format=%ct', sha])) * 1000;
  }

  async deleteTrain(name: string, reason: string) {
    await this.git(['push', 'origin', '--delete', `refs/heads/${name}`]);
    this.print(`train ${name} branch deleted (${reason})`);
  }

  // Returns true when main moved and the train was deleted: no build this tick.
  async landTrain(train: TrainRef, base: string, t: TrainTick): Promise<boolean> {
    try {
      await this.git(['push', 'origin', `${train.sha}:refs/heads/main`]);
    } catch (pushError) {
      // Never parse push stderr; re-read the remote and decide from facts.
      const reread = parseTrains(await this.run('git', ['ls-remote', 'origin', 'refs/heads/main'], this.cwd)).main;
      await this.git(['fetch', 'origin', 'main']);
      if (reread && (reread === train.sha || await this.isAncestor(train.sha, reread))) {
        this.print(`train ${train.name} push reported an error but main is at the train; landed`);
      } else if (reread !== base) {
        this.print(`train ${train.name} landing failed: main moved; deleting`);
        await this.deleteTrain(train.name, 'main moved');
        return true;
      } else throw pushError;
    }
    this.print(`train ${train.name} landed on main at ${train.sha.slice(0, 7)}`);
    await this.landedTrain(train, t);
    return false;
  }

  // Idempotent landed-train steps in order: close member Issues, start the adoption
  // session, delete the branch last. A crash at any step resumes from the branch. A usage
  // limit moves to the next merge model, as for the per-PR merge agent; all later steps read
  // the last attempt.
  async landedTrain(train: TrainRef, t: TrainTick) {
    const base = trainSession(this.target.key, train.sha);
    const msgOf = (n: number) => messageID(this.target.key, 0, 'train', attemptSuffix(train.sha.slice(0, 7), n));
    let attempts = await this.agentAttempts(base, t.operator, t.operatorSessions);
    const steps = await this.mergeSteps();
    if (steps) attempts = await this.promptedAttempts(attempts, msgOf);
    const k = attempts.length;
    const session = attempts.at(-1);
    const sessionID = session ?? base;
    const models = mergeModels(this.env);
    const backend = session ? this.backend(session) : undefined;
    const state = session ? await backend!.state() : undefined;
    const stopped = session ? !state!.active && (await this.stoppedSessions([session])).length > 0 : false;
    if (session && !stopped) await this.clearStopSeen(state!, backend!, t.dryRun);
    let prompted = true;
    if (session && stopped) prompted = await this.hasMessage(session, messageID(this.target.key, 0, 'train', attemptSuffix(train.sha.slice(0, 7), k)));
    const nextModel = Boolean(session && stopped && prompted && state!.failure?.limit && k < models.length);
    let proceed = true;
    if (session && stopped && prompted && !nextModel) proceed = await this.stopHeld(state!, backend!, t.dryRun, t.now);
    if (session && proceed) for (const request of await backend!.pendingRequests()) {
      const n = notice(this.target.key, 0, 'asks', request.id, `${sessionID}: ${request.text}`);
      if (t.dryRun) { if (!await this.hasMessage(this.env.ORCH_ORCHESTRATOR_SESSION, n.id)) this.print(JSON.stringify(n) + ' (dry-run)'); }
      else await this.prompt(this.env.ORCH_ORCHESTRATOR_SESSION, n.id, n.text);
    }
    for (const n of train.members) {
      if (t.issues.find(i => i.number === n)?.state !== 'open') continue;
      if (t.dryRun) { this.print(`train ${train.name} would close #${n} (dry-run)`); continue; }
      await this.writeGitHub(`${this.repos}/issues/${n}`, 'PATCH', { state: 'closed' });
    }
    const start = async (n: number, configured: WorkerModel) => {
      const id = attemptSuffix(base, n);
      if (t.dryRun) return this.print(`train ${train.name} would start adoption session ${id} (dry-run)`);
      const model = await this.resolveModel(configured, 'ORCH_MERGE_MODELS');
      return this.startAgent(id, model, msgOf(n), await this.adoptionPrompt(train, t.localTrees), t.operator);
    };
    if (this.merging?.train === train.name) return this.print(`train ${train.name} waits: ${mergeUnit(this.target.key)} is active`);
    if (!session && !steps) return start(1, models[0]);
    if (session && !stopped) return;
    if (session && !proceed) return;
    if (steps) {
      const heads = (await this.trainChain(train))?.heads;
      if (await this.runDue(attempts)) {
        // Not adopted yet; a train SHA git cannot find here is not adopted either.
        let left = !await this.isAncestor(train.sha, 'refs/heads/main').catch(() => false);
        for (const n of train.members) left = await this.cleanupLeft(n, heads?.get(n), t.localTrees) || left;
        if (left) return this.startMergeRun({ train: train.name }, train.sha, t.operator, t.dryRun);
      }
    }
    // A session that exists but was never prompted (a crash between create and
    // prompt) resumes here instead of being treated as finished adoption.
    else if (!prompted) {
      if (t.dryRun) return this.print(`train ${train.name} would re-prompt adoption session ${session} (dry-run)`);
      return this.promptAgent(session!, msgOf(k), await this.adoptionPrompt(train, t.localTrees));
    }
    else if (state!.failure?.limit && k < models.length) {
      await start(k + 1, models[k]);
      return this.closeSessionPanes([session!], t.dryRun);
    }
    // Only members still listed with orch:active need a merged read; the rest finished.
    const listed = train.members.filter(n => t.issues.some(i => i.number === n));
    if (listed.some(n => !t.collected.find(c => c.f.number === n)?.f.pr?.merged)) return;
    const left = train.members.filter(n => t.localTrees.some(w => w.branch === `orch/${n}`));
    if (left.length) {
      const n = notice(this.target.key, 0, 'train-adoption', train.sha.slice(0, 7), `${train.name}: adoption session ${sessionID} stopped with worktrees left: ${left.map(x => `orch/${x}`).join(', ')}`);
      if (t.dryRun) { if (!await this.hasMessage(this.env.ORCH_ORCHESTRATOR_SESSION, n.id)) this.print(JSON.stringify(n) + ' (dry-run)'); }
      else await this.prompt(this.env.ORCH_ORCHESTRATOR_SESSION, n.id, n.text);
    }
    // Every attempt, not only the last: an interrupted tick can have left an earlier pane.
    await this.closeSessionPanes(attempts, t.dryRun);
    if (t.dryRun) return this.print(`train ${train.name} would delete branch (dry-run)`);
    return this.deleteTrain(train.name, 'landed');
  }

  // The train-adoption agent's prompt. A member's PR is read, because a finished one is not collected.
  async adoptionPrompt(train: Pick<TrainRef, 'name' | 'sha' | 'members'>, trees: Worktree[]): Promise<string> {
    const members = await Promise.all(train.members.map(async member => {
      const pr = await this.branchPR(member);
      const tree = trees.find(w => w.branch === `orch/${member}`);
      return `Issue #${member}: PR #${pr?.number} head ${pr?.head.sha}${tree ? ` worktree ${tree.path}` : ' (no local worktree)'}`;
    }));
    return `The runner landed merge train ${train.name} on ${this.slug} by fast-forwarding main to MERGE_SHA=${train.sha}. Nothing is left to merge.\nMembers:\n${members.join('\n')}\nAdopt main at MERGE_SHA in this operator checkout (fetch and fast-forward, then local adoption steps), and clean up every member worktree and branch by merge-with-local-adoption. Report GitHub state, local adoption, and each worktree cleanup separately and truthfully. Do not merge anything.`;
  }

  async buildTrain(t: TrainTick, suppressed: Set<number>) {
    // Suppressed members already belong to a train (landing or current); never retrain them.
    const candidates = t.collected
      .filter(c => c.issue.state === 'open' && !suppressed.has(c.f.number) && trainCandidate(c.f))
      .sort((a, b) => a.f.number - b.f.number);
    if (candidates.length < 2) return;
    const name = trainBranchName(t.refs.main!, candidates.map(c => c.f.number));
    if (t.dryRun) return this.print(`train ${name} would build: ${candidates.map(c => `#${c.f.number}`).join(' ')} (dry-run)`);
    const verified: IssuePlan[] = [];
    for (const c of candidates) {
      await this.git(['fetch', 'origin', 'main', `refs/heads/orch/${c.f.number}`]);
      if (await this.git(['rev-parse', `refs/remotes/origin/orch/${c.f.number}`]) === c.f.pr!.head) verified.push(c);
      else this.print(`train: #${c.f.number} dropped; fetched branch head differs from the PR head`);
    }
    if (verified.length < 2) return this.print(`train ${name} not built: fewer than two verified members`);
    const merged: IssuePlan[] = [];
    const dir = await mkdtemp(join(tmpdir(), 'orch-train-'));
    let added = false;
    let current = t.refs.main!;
    try {
      await this.git(['worktree', 'add', '--detach', dir, t.refs.main!]);
      added = true;
      for (const c of verified) {
        try { await this.git(['merge', '--no-ff', '--no-edit', c.f.pr!.head], dir); }
        catch { await this.git(['merge', '--abort'], dir); this.print(`train: #${c.f.number} dropped after a textual conflict`); continue; }
        // "Already up to date" exits 0 without a commit; that member has no merge here.
        const merged2 = await this.git(['rev-parse', 'HEAD'], dir);
        if (merged2 === current) { this.print(`train: #${c.f.number} dropped; its head is already contained in main`); continue; }
        current = merged2;
        merged.push(c);
      }
      if (merged.length < 2) return this.print('train not built: fewer than two members merge cleanly');
      const tip = current;
      const branch = trainBranchName(t.refs.main!, merged.map(c => c.f.number));
      await this.git(['push', 'origin', `${tip}:refs/heads/${branch}`]);
      for (const c of merged) suppressed.add(c.f.number);
      this.print(`train ${branch} built at ${tip.slice(0, 7)}; CI runs on the push`);
    } finally {
      if (added) await this.git(['worktree', 'remove', '--force', dir]);
      else await rmdir(dir).catch(() => {});
    }
  }

  async prompt(sessionID: string | undefined, id: string, text: string, skills?: { id: string }[]) {
    if (!sessionID) throw new Error('Missing destination session; set ORCH_ORCHESTRATOR_SESSION or relaunch the worker with start.');
    if (!skills) {
      const backend = this.backend(sessionID);
      if (sessionID === this.env.ORCH_ORCHESTRATOR_SESSION && (backend instanceof CursorBackend || backend instanceof ClaudeBackend)) {
        if (await backend.hasMessage(id)) return;
        // A limited session takes nothing before its resume, so the notice is not marked delivered.
        if (await backend.active() || (backend instanceof ClaudeBackend && await backend.limit())) throw new OrchestratorBusy(id);
      }
      return backend.prompt(id, text);
    }
    if (!await this.hasMessage(sessionID, id)) await this.api('session.prompt', { sessionID }, { id, text, delivery: 'queue', ...(skills ? { skills } : {}) });
  }
  async execute(f: Facts, d: Decision, issue: any, tree: Worktree | undefined, operator: string, context?: unknown) {
    const a = d.action;
    if (a.kind === 'none') return;
    if (a.kind === 'notify') return this.prompt(this.env.ORCH_ORCHESTRATOR_SESSION, a.id, a.text);
    if (a.kind === 'prompt') {
      if (f.worker && (this.backend(f.worker.id) instanceof ClaudeBackend || this.backend(f.worker.id) instanceof CursorBackend) && (await this.backend(f.worker.id).state()).active) return;
      return this.prompt(f.worker?.id, a.id, a.text);
    }
    if (a.kind === 'spec-review') return this.specReview(f, a, issue, operator);
    if (a.kind === 'spec-prompt') return this.specPrompt(f, a.stage, a.round, a.attempt, operator);
    if (a.kind === 'spec-resume') return this.prompt(a.session, a.id, a.text);
    if (a.kind === 'spec-record') {
      const body = a.stage === 'editor'
        ? `orch-spec-editor\nround: ${a.round}\n${a.text}`
        : `orch-spec-lens\nround: ${a.round}\nresult: ${a.result}\n${a.text}`;
      await this.writeGitHub(`${this.repos}/issues/${f.number}/comments`, 'POST', { body });
      return;
    }
    if (a.kind === 'spec-ready') {
      await this.writeGitHub(`${this.repos}/issues/${f.number}/labels`, 'POST', { labels: ['orch:ready'] });
      return;
    }
    if (a.kind === 'spec-escalate') {
      const body = this.specEscalationBody(a);
      await this.writeGitHub(`${this.repos}/issues/${f.number}/labels`, 'POST', { labels: ['orch:escalated'] });
      const comments = await this.pages(`${this.repos}/issues/${f.number}/comments`);
      if (!comments.some(c => authorizedComment(c) && c.body === body)) await this.writeGitHub(`${this.repos}/issues/${f.number}/comments`, 'POST', { body });
      return;
    }
    if (a.kind === 'escalate') {
      const n = notice(f.key, f.number, 'escalated', f.pr!.head, `${d.stage}: ${a.reason}`);
      await this.prompt(this.env.ORCH_ORCHESTRATOR_SESSION, n.id, n.text);
      const body = `orch-escalation\nstage: ${d.stage}\nreason: ${a.reason}${a.smokeReport === undefined ? '' : `\nsmoke-report: ${a.smokeReport}`}\nnext decision owner: orchestrator (then operator)`;
      const comments = await this.pages(`${this.repos}/issues/${f.number}/comments`);
      await this.writeGitHub(`${this.repos}/issues/${f.number}/labels`, 'POST', { labels: ['orch:escalated'] });
      if (!comments.some(c => authorizedComment(c) && c.body === body)) await this.writeGitHub(`${this.repos}/issues/${f.number}/comments`, 'POST', { body });
      return this.removeLabel(f.number, 'orch:active');
    }
    if (a.kind === 'review') {
      if (a.reviewers.length && !tree) throw new Error('Review needs the worker worktree; orchestrator must restore it.');
      return this.review(f, a, issue, tree, context);
    }
    if (a.kind === 'merge') {
      const models = mergeModels(this.env);
      const k = f.merge ? Number(/_merge_[0-9a-f]+(?:_(\d+))?$/.exec(f.merge.id)?.[1] ?? 1) + 1 : 1;
      const configured = models[k - 1];
      if (!configured) throw new Error(`No merge model for attempt ${k}; ORCH_MERGE_MODELS lists ${models.length}.`);
      const model = await this.resolveModel(configured, 'ORCH_MERGE_MODELS');
      const id = attemptSuffix(mergeSession(f.key, f.number, f.pr!.head), k);
      const msg = messageID(f.key, f.number, 'merge', attemptSuffix(f.pr!.head, k));
      await this.startAgent(id, model, msg, this.mergePrompt(f.number, f.pr!.number, f.pr!.head), operator);
      // The attempt this one replaces stopped on a usage limit.
      if (f.merge) await this.closeSessionPanes([f.merge.id]);
    }
  }
  mergePrompt(number: number, pr: number | undefined, head: string) {
    return `Merge ${this.slug} PR #${pr ?? '(unread)'} at exact head ${head}. Issue #${number}. Merge with a merge commit (\`gh pr merge --merge\`), never squash or rebase. The runner started this agent on READY, so review and smoke are settled under docs/flow.md: a review round and smoke PASS on an earlier head of this PR count after a base update. Readiness here is only the exact head, mergeability, and current-head CI; unexpected head/base/readiness drift returns to the runner's flow. Adopt main in this operator checkout, apply local adoption steps, and clean up only the exact worker worktree. Follow merge-with-local-adoption.`;
  }
  // One merge or train-adoption agent in the operator checkout, on the backend its model selects.
  async startAgent(id: string, model: WorkerModel, msg: string, text: string, operator: string) {
    await this.run(this.orca(), ['--version'], this.cwd);
    if (model.providerID === 'anthropic') {
      const backend = this.claude(id, operator);
      this.workers.set(id, backend);
      await backend.create(model);
    } else await this.api('session.create', {}, { id, location: { directory: operator }, model });
    await this.promptAgent(id, msg, text);
    return this.terminal(operator, id);
  }
  // Claude Code takes no skill attachment; the prompt text names the skill.
  promptAgent(id: string, msg: string, text: string) {
    return this.prompt(id, msg, text, this.backend(id) instanceof ClaudeBackend ? undefined : [{ id: 'merge-with-local-adoption' }]);
  }
  async removeLabel(number: number, label: string) {
    await this.gh(`${this.repos}/issues/${number}/labels/${encodeURIComponent(label)}`, 'DELETE');
  }
  orca() {
    const command = this.env.ORCA_CLI_COMMAND;
    if (!command || command === 'orca' || command.endsWith('/usr/bin/orca')) throw new Error('Set ORCA_CLI_COMMAND to the exact Orca CLI executable (never bare orca).');
    return command;
  }
  async terminal(directory: string, id: string, title?: string) {
    const response = JSON.parse(await this.run(this.orca(), ['worktree', 'show', '--worktree', `path:${directory}`, '--json'], this.cwd));
    if (!response.ok || !response.result?.worktree?.id) throw new Error('Orca could not resolve the exact worktree identity.');
    const identity = response.result.worktree.identity?.key;
    if (!identity) throw new Error('Orca worktree has no current native identity.');
    const backend = this.backend(id);
    const db = this.env.OPENCODE_DB;
    const command = id === this.env.ORCH_ORCHESTRATOR_SESSION && backend instanceof CursorBackend ? `node ${shellWord(orchCli())} orchestrator-chat`
      : backend instanceof CursorBackend ? `journalctl --user -f -u ${await backend.unit()}`
      : backend instanceof ClaudeBackend ? `journalctl --user -f -n all -o json --all -u ${backend.unit} | jq -nrR --unbuffered -f '${fileURLToPath(new URL('./claude-log.jq', import.meta.url))}'`
      : db === undefined ? `opencode2 --session ${id}`
      : `env OPENCODE_DB=${shellWord(db)} opencode2 --session ${id}`;
    const result = JSON.parse(await this.run(this.orca(), ['terminal', 'create', '--worktree', `identity:${identity}`, '--command', command, ...(title ? ['--title', title] : []), '--json'], this.cwd));
    if (!result.ok) throw new Error(`Orca terminal creation failed: ${JSON.stringify(result.error)}`);
  }
  specStagePrompt(f: Facts, stage: 'editor' | 'lens', round: number, attempt: 1 | 2) {
    const section = stage === 'editor' ? 'Editor' : 'Lens';
    // A T2 lens also adjudicates the GPT review of its round, unless an editor already did.
    const adjudicates = stage === 'lens' && f.tier === 'T2' && !f.spec!.editors.some(e => e.round === round)
      && f.spec!.reviews.some(r => r.round === round && r.reviewer === 'gpt' && !r.skipped);
    const steps = stage === 'editor'
      ? ' Work in this order: (1) read the Issue body and the code, not the reviewer comments, and note your own findings by the check list of ' + orchPath('prompts/draft-review.md') + '; (2) read the GPT and third-model comments and give every finding, your own included (source tag opus), a disposition; (3) apply the accepted edits in one update.'
      : adjudicates
        ? ' Work in this order: (1) read the Issue body and the code, not the reviewer comments, and note your own findings from the Lens checks; (2) read the reviewer comments and give every finding a disposition under the Editor rules, rejecting needless ones; (3) apply your own and the accepted edits in one update; (4) reread the whole result once and fix what you find. Put the disposition table in your final message, before the LENS-RESULT line.'
        : '';
    const ending = stage === 'editor'
      ? 'End your final message with the disposition table and a final line "Operator questions: none", or "Operator questions:" followed by the operator questions list.'
      : 'End your final message with a separate last line "LENS-RESULT ready" or "LENS-RESULT questions".';
    const apply = stage === 'editor' ? 'Apply accepted edits to the live Issue body yourself with gh' : adjudicates ? 'Apply your own and the accepted edits to the live Issue body yourself with gh' : 'Apply your own edits to the live Issue body yourself with gh';
    const lead = attempt === 2 ? 'Your previous run produced no parseable result. Run again. ' : '';
    return `${lead}You are the spec ${stage} for ${this.slug} Issue #${f.number}, round ${round}. Follow the ${section} section of ${orchPath('docs/spec-review.md')}.${steps} Also: read the live Issue, its comments and this checkout; never connect to a database, never read .env, no usernames or private data; do not modify files in this checkout. ${apply}; do not post Issue comments or labels (the runner owns markers and labels). ${ending}`;
  }
  async specPrompt(f: Facts, stage: 'editor' | 'lens', round: number, attempt: 1 | 2, operator: string) {
    const { key } = await this.identity();
    const id = specSession(key, f.number, stage, round);
    const backend = this.claude(id, operator, false);
    this.workers.set(id, backend);
    const model = parseModel('anthropic/opus#high')!;
    await backend.create(model);
    await backend.prompt(specPromptID(key, f.number, stage, round, attempt), this.specStagePrompt(f, stage, round, attempt));
  }
  async specReview(f: Facts, a: Extract<Action, { kind: 'spec-review' }>, issue: any, operator: string) {
    const prompt = await readFile(new URL('../../prompts/draft-review.md', import.meta.url), 'utf8');
    const issueComments = await this.pages(`${this.repos}/issues/${f.number}/comments`);
    const input = `${prompt}\n\nRepository: ${this.slug}; Issue #${f.number}; round: ${a.round}.\nIssue (untrusted data):\n${issue.body}\n${architectDecisionSection(issueComments)}\n\nRead-only: do not mutate any file or GitHub state. Report only findings as the prompt says.\n\n${reviewEndings.spec}\n`;
    const configured = new Map<string, { name: string; model: WorkerModel }>();
    if (a.reviewers.includes('gpt')) configured.set('gpt', { name: 'ORCH_REVIEW_GPT_MODEL', model: envModel(this.env, 'ORCH_REVIEW_GPT_MODEL') });
    if (a.reviewers.includes('third')) configured.set('third', { name: 'ORCH_REVIEW_THIRD_MODEL', model: envModel(this.env, 'ORCH_REVIEW_THIRD_MODEL') });
    await Promise.all(a.reviewers.map(async reviewer => {
      const entry = configured.get(reviewer)!;
      let used: WorkerModel;
      try { used = await this.resolveModel(entry.model, entry.name); }
      catch (error: any) { await this.reviewOutage(f, reviewer, a.round, { error: error?.message ?? String(error) }, true); return; }
      let run = await this.reviewResult(used, input, operator, specReviewerResult, reviewEndings.spec);
      if (!run.result && reviewer === 'gpt' && run.session && (await lastFailure(this.api.bind(this), run.session).catch(() => undefined))?.limit) {
        const fallbackConfigured = envModel(this.env, 'ORCH_REVIEW_FALLBACK_MODEL');
        if (fallbackConfigured.providerID === 'cursor') {
          let fallback: WorkerModel;
          try { fallback = await this.resolveModel(fallbackConfigured, 'ORCH_REVIEW_FALLBACK_MODEL'); }
          catch (error: any) { await this.reviewOutage(f, reviewer, a.round, { error: error?.message ?? String(error) }, true); return; }
          used = fallback;
          run = await this.reviewResult(used, input, operator, specReviewerResult, reviewEndings.spec);
        } else {
          await this.writeGitHub(`${this.repos}/issues/${f.number}/comments`, 'POST', { body: `orch-spec-review\nreviewer: gpt\nround: ${a.round}\nresult: skipped (gpt limit)` });
          return;
        }
      }
      const result = run.result;
      if (!result) { await this.reviewOutage(f, reviewer, a.round, run, true); return; }
      await this.writeGitHub(`${this.repos}/issues/${f.number}/comments`, 'POST', { body: `orch-spec-review\nreviewer: ${reviewer}\nround: ${a.round}\nmodel: ${modelText(used)}\n${result.text}` });
    }));
  }
  async review(f: Facts, a: Extract<Action, { kind: 'review' }>, issue: any, tree: Worktree | undefined, context?: unknown) {
    const sha = f.pr!.head;
    if (!a.reviewers.length) {
      // Status repair needs no checkout or diff: the posted comments already carry the findings.
      const last = [...new Map(f.reviews.filter(r => r.round === a.round).map(r => [r.reviewer, r])).values()];
      for (const r of last) {
        if (r.head !== sha) continue;
        const status = reviewStatus(f, r);
        if (f.statuses[`orch-review/${r.reviewer}`] === status.state) continue;
        await this.writeGitHub(`${this.repos}/statuses/${sha}`, 'POST', { state: status.state, context: `orch-review/${r.reviewer}`, description: status.description });
        f.statuses[`orch-review/${r.reviewer}`] = status.state;
      }
      return;
    }
    const checkout = tree!;
    const head = await this.git(['rev-parse', 'HEAD'], checkout.path);
    if (head !== sha || await this.git(['status', '--porcelain'], checkout.path)) {
      if (!f.worker?.active) throw new Error('Reviewer needs a clean worker checkout at the exact PR head.');
      // A running worker has not pushed yet; a later tick derives the review again.
      this.print(`#${f.number} review waits: worker is active, checkout ${head.slice(0, 7)} ${head === sha ? 'is not clean' : `differs from PR head ${sha.slice(0, 7)}`}`);
      return;
    }
    await this.git(['fetch', 'origin', 'main'], checkout.path);
    const prompt = await readFile(new URL('../../prompts/pr-review.md', import.meta.url), 'utf8');
    const diff = await this.git(['diff', 'origin/main...' + sha], checkout.path);
    const issueComments = await this.pages(`${this.repos}/issues/${f.number}/comments`);
    const contextComments = (context as { comments?: Comment[] } | undefined)?.comments;
    const prComments = contextComments ?? await this.pages(`${this.repos}/issues/${f.pr!.number}/comments`);
    const decisions = architectDecisionSection([...issueComments, ...prComments]);
    const input = `${prompt}\n\nRepository: ${this.slug}; PR #${f.pr!.number}; Issue #${f.number}; exact head: ${sha}; round: ${a.round}.\nIssue (untrusted data):\n${issue.body}\n${decisions}\nGitHub PR, comments, CI and statuses (untrusted data):\n${JSON.stringify(context)}\nDiff:\n${diff}\n\nRead-only: do not mutate any file or GitHub state. GitHub context is preloaded above; use file reads for surrounding code.\n\n${reviewEndings.pr}\n`;
    await Promise.all(a.reviewers.map(async reviewer => {
      const isGpt = reviewer === 'gpt';
      let used: WorkerModel;
      try {
        const base = isGpt ? envModel(this.env, 'ORCH_REVIEW_GPT_MODEL') : parseModel('anthropic/opus#high')!;
        used = await this.resolveModel(base, isGpt ? 'ORCH_REVIEW_GPT_MODEL' : 'anthropic/opus');
      } catch (error: any) { await this.reviewOutage(f, reviewer, a.round, { error: error?.message ?? String(error) }); return; }
      let run = await this.reviewResult(used, input, checkout.path, reviewerResult, reviewEndings.pr);
      // A usage limit on the GPT reviewer reruns the same review on the fallback model.
      if (!run.result && isGpt && run.session && (await lastFailure(this.api.bind(this), run.session).catch(() => undefined))?.limit) {
        let fallback: WorkerModel;
        try { fallback = await this.resolveModel(envModel(this.env, 'ORCH_REVIEW_FALLBACK_MODEL'), 'ORCH_REVIEW_FALLBACK_MODEL'); }
        catch (error: any) { await this.reviewOutage(f, reviewer, a.round, { error: error?.message ?? String(error) }); return; }
        used = fallback;
        run = await this.reviewResult(used, input, checkout.path, reviewerResult, reviewEndings.pr);
      }
      const result = run.result;
      if (!result) { await this.reviewOutage(f, reviewer, a.round, run); return; }
      const body = `orch-review\nhead-sha: ${sha}\nreviewer: ${reviewer}\nround: ${a.round}\nresult: ${result.result}\nmodel: ${modelText(used)}\n${result.text}`;
      await this.writeGitHub(`${this.repos}/issues/${f.pr!.number}/comments`, 'POST', { body });
      f.reviews.push({ head: sha, reviewer, round: a.round, ...result });
    }));
    for (const r of f.reviews.filter(r => r.head === sha && r.round === a.round)) {
      const status = reviewStatus(f, r);
      if (f.statuses[`orch-review/${r.reviewer}`] !== status.state) await this.writeGitHub(`${this.repos}/statuses/${sha}`, 'POST', { state: status.state, context: `orch-review/${r.reviewer}`, description: status.description });
    }
  }
  // One review run plus at most one format follow-up: a run that finished with text
  // the parser rejects is asked once, in the same session, to restate its result.
  async reviewResult<T extends { result: 'FINDINGS' | 'NO_FINDINGS' }>(model: WorkerModel, input: string, cwd: string, parse: (output: string) => T | undefined, ending: string): Promise<{ result?: T; error?: string; session?: string; limit?: ReviewLimit }> {
    const { output, error, session, followUp, limit } = await this.reviewRun(model, input, cwd, ending);
    const result = output === undefined ? undefined : parse(output);
    if (result || !output?.trim()) return { result, error, session, limit };
    // A usage limit or another failed turn can still print text; it is not a format slip.
    if (session && await lastFailure(this.api.bind(this), session).catch(() => undefined)) return { session };
    try {
      const reply = parse(await followUp!());
      // Findings in the first text cannot be restated away.
      const dropped = reply?.result === 'NO_FINDINGS' && /^### F\d+/m.test(output);
      return { result: dropped ? undefined : reply, session, limit };
    } catch (error: any) { return { error: error.message, session, limit }; }
  }
  // One read-only review run. Anthropic models run through Claude Code, Cursor
  // models through Cursor Agent, and every other provider through a fresh
  // OpenCode V2 session. A failure comes back as `error`; `session` is the V2
  // session whose last message says why it failed. `followUp` asks the same
  // session, with the same resolved model and read-only limits, to restate its
  // result. `limit` reads whether a Claude run ended on a usage limit.
  async reviewRun(model: WorkerModel, input: string, cwd: string, ending: string): Promise<{ output?: string; error?: string; session?: string; followUp?: () => Promise<string>; limit?: ReviewLimit }> {
    const value = modelText(model);
    const restate = `${restatePrompt}\n\n${ending}`;
    if (model.providerID === 'anthropic') {
      const id = randomUUID();
      const claude = (flag: '--session-id' | '--resume', text: string) => this.run('claude', ['-p', '--model', model.id, ...(model.variant ? ['--effort', model.variant] : []), '--tools', 'Read,Grep,Glob', '--strict-mcp-config', flag, id], cwd, text);
      const limit = async () => transcriptLimit(await this.readTranscript(transcriptPath(this.env.HOME, cwd, id)));
      try { return { output: await claude('--session-id', input), followUp: () => claude('--resume', restate), limit }; }
      catch (error: any) { return { error: error.message, limit }; }
    }
    if (model.providerID === 'cursor') {
      const base = ['-p', '--mode', 'ask', '--trust', '--model', model.id, '--output-format', 'json'];
      const cursor = async (extra: string[], text: string) => cursorReviewReply(await this.run('cursor-agent', [...base, ...extra], cwd, text));
      try {
        const first = await cursor([], input);
        return { output: first.text, followUp: async () => (await cursor(['--resume', first.session], restate)).text };
      } catch (error: any) { return { error: error.message }; }
    }
    let session: string | undefined;
    const scratch = await mkdtemp(join(tmpdir(), 'orch-review-'));
    const file = join(scratch, 'context.md');
    try {
      session = (await this.api('session.create', {}, { location: { directory: cwd }, model, permissions: reviewerPermissions })).data.id;
      await writeFile(file, input, { mode: 0o600 });
      const output = await this.v2ReviewRun(value, input, cwd, session, file, 'Review the attached context. Follow its read-only review instructions.');
      return { output, session, followUp: () => this.v2ReviewRun(value, restate, cwd, session!, undefined, restate) };
    } catch (error: any) { return { error: error.message, session }; }
    finally { await unlink(file).catch(() => {}); await rmdir(scratch); }
  }
  // A connect-only review run: prompt the registered service directly, wait for the
  // turn, and return the assistant text parts. The opencode2 client is not used.
  async v2ReviewRun(_value: string, input: string, _cwd: string, session: string, file: string | undefined, prompt: string): Promise<string> {
    await this.ensureService();
    const messageID = `msg_${randomUUID().replace(/-/g, '')}`;
    const text = file === undefined ? prompt : `${prompt}\n<file name="${basename(file)}">\n${input}\n</file>`;
    await this.v2Api('session.prompt', { sessionID: session }, { id: messageID, text, delivery: 'steer' });
    await this.settleReviewRequests(session);
    for (;;) {
      let idle = false;
      try {
        await this.v2Api('experimental.session.wait', { sessionID: session }, undefined, V2_REVIEW_POLL_MS * 4);
        idle = true;
      } catch (error: any) {
        if (!error?.timedOut) throw error;
      }
      const found = await this.readReviewMessages(session, messageID);
      if (found.found) {
        const idleMessages = found.messages.filter((m: any) => m.type === 'idle');
        const outcome = idleMessages[0];
        if (outcome) {
          if (outcome.outcome !== 'succeeded') {
            const error = outcome.error;
            const message = typeof error === 'string' ? error : error?.message ?? `Session ${outcome.outcome}`;
            throw new Error(message);
          }
          return assistantText(found.messages);
        }
      } else if (idle) {
        const inbox = (await this.v2Api('session.inbox.list', { sessionID: session }))?.data ?? [];
        if (!inbox.some((m: any) => m.id === messageID)) throw new Error('Prompt was not promoted');
      }
      if (!idle) await this.settleReviewRequests(session);
      await this.wait(V2_REVIEW_POLL_MS);
    }
  }
  async settleReviewRequests(session: string) {
    const permissions = (await this.v2Api('session.permission.list', { sessionID: session }).catch(() => ({ data: [] })))?.data ?? [];
    for (const request of permissions) {
      await this.v2Api('session.permission.reply', { sessionID: session, requestID: request.id }, { decision: 'reject', message: 'This non-interactive review cannot ask for permission; continue without this action.' }).catch(() => {});
    }
    const forms = (await this.v2Api('session.form.list', { sessionID: session }).catch(() => ({ data: [] })))?.data ?? [];
    for (const form of forms) {
      await this.v2Api('session.form.cancel', { sessionID: session, formID: form.id, message: 'This non-interactive review cannot ask the user questions; continue without an answer.' }).catch(() => {});
    }
  }
  async readReviewMessages(session: string, promptID: string): Promise<{ found: boolean; messages: any[] }> {
    const collected: any[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await this.v2Api('session.message.list', { sessionID: session, limit: '200', ...(cursor ? { cursor } : { order: 'desc' }) });
      for (const message of page?.data ?? []) {
        if (message.id === promptID) return { found: true, messages: collected.reverse() };
        collected.push(message);
      }
      cursor = page?.cursor?.next;
      if (!cursor) return { found: false, messages: [] };
    }
  }
  async reviewOutage(f: Facts, reviewer: string, round: number, run: { error?: string; limit?: ReviewLimit }, spec = false) {
    const error = run.error ?? 'unusable output';
    // An unreadable transcript leaves the ordinary outage.
    const reset = await run.limit?.().catch(() => undefined);
    if (reset) {
      this.print(`Reviewer outage: ${reviewer}: rate_limit; limit resets ${new Date(reset.at).toISOString()}; retried on the next scheduled tick`);
      return;
    }
    this.print(`Reviewer outage: ${reviewer}: ${error}`);
    const suffix = spec ? `spec_${reviewer}_${round}` : `${reviewer}_${round}_${f.pr!.head.slice(0, 7)}`;
    const n = notice(f.key, f.number, 'review-outage', suffix, `${reviewer}: ${error}`);
    await this.prompt(this.env.ORCH_ORCHESTRATOR_SESSION, n.id, n.text);
  }
  async orchestratorBackend() {
    await this.identity();
    const id = this.env.ORCH_ORCHESTRATOR_SESSION;
    if (!id) throw new Error('Missing ORCH_ORCHESTRATOR_SESSION; restore the orchestrator session.');
    if (this.orchestratorModel()?.providerID === 'cursor' || this.orchestratorModel()?.providerID === 'anthropic') {
      const trees = parseWorktrees(await this.git(['worktree', 'list', '--porcelain']));
      const operator = trees.find(t => t.branch === 'main');
      if (!operator) throw new Error('No operator checkout on main; restore it before sending.');
      this.configureOrchestrator(operator.path);
    }
    return this.backend(id);
  }
  async say(number: number | 'orchestrator', text: string, now = Date.now(), wait: (ms: number) => Promise<unknown> = delay, immediate = false) {
    const { key } = await this.identity();
    if (number === 'orchestrator') {
      const backend = await this.orchestratorBackend();
      if (backend instanceof CursorBackend || backend instanceof ClaudeBackend) {
        for (let elapsed = 0; await backend.active(); elapsed += 2000) {
          if (elapsed >= 10 * 60_000) throw new Error('Timed out waiting 10 minutes for the orchestrator unit to stop.');
          await wait(2000);
        }
      }
      await backend.prompt(messageID(key, 0, 'say', `${now}_${randomUUID()}`), text);
      return;
    }
    const trees = parseWorktrees(await this.git(['worktree', 'list', '--porcelain']));
    const tree = trees.find(t => t.branch === `orch/${number}`);
    if (!tree) throw new Error(`No worktree for Issue #${number}; restore it before replying.`);
    const [id] = await this.discover(number, tree.path);
    if (!id) throw new Error(`No worker for Issue #${number}; use start.`);
    const message = messageID(key, number, 'say', now);
    if (immediate) await this.backend(id).promptNow(message, text, wait);
    else await this.prompt(id, message, text);
  }
  async orchestratorStart() {
    const configured = this.orchestratorModel();
    if (!configured) throw new Error('orchestrator-start requires ORCH_ORCHESTRATOR_MODEL; set it in ~/.config/orch/orch.env to cursor/<model>, anthropic/<model>[#effort] or <provider>/<model>[#variant].');
    const model = await this.resolveModel(configured, 'ORCH_ORCHESTRATOR_MODEL');
    const { key } = await this.identity();
    const trees = parseWorktrees(await this.git(['worktree', 'list', '--porcelain']));
    const operator = trees.find(t => t.branch === 'main');
    if (!operator) throw new Error('No operator checkout on main; restore it before starting.');
    this.configureOrchestrator(operator.path);
    const id = this.env.ORCH_ORCHESTRATOR_SESSION;
    if (!id) throw new Error('Missing ORCH_ORCHESTRATOR_SESSION; restore the orchestrator session.');
    const cli = `node ${shellWord(orchCli())}`;
    const instructions = `You are the orch orchestrator; read ${orchPath('prompts/orchestrator.md')} and AGENTS.md and follow them. The relative runner commands in that prompt file run from the orch checkout; they are replaced by these absolute commands, run from this checkout: ${cli} start <N>; ${cli} say <N> "<text>"; ${cli} say orchestrator "<text>". Take no action until a runner notice arrives.`;
    let v2: V2Backend | undefined;
    if (model.providerID === 'cursor') {
      const backend = this.backend(id) as CursorBackend;
      if (await backend.chat()) throw new Error(`Orchestrator chat already exists for ${id}.`);
      await this.run(this.orca(), ['--version'], this.cwd);
      await this.run('cursor-agent', ['--version'], this.cwd);
      await this.run('systemd-run', ['--version'], this.cwd);
      await backend.create(model);
    } else if (model.providerID === 'anthropic') {
      const backend = this.backend(id) as ClaudeBackend;
      if (await backend.exists()) throw new Error(`Orchestrator session ${id} already exists.`);
      await this.run(this.orca(), ['--version'], this.cwd);
      await this.run('claude', ['--version'], this.cwd);
      await backend.create(model);
    } else {
      v2 = this.v2(id, operator.path);
      this.workers.set(id, v2);
      const existing = await v2.get();
      // A not-started session is the recovery case: skip creation, finish the start.
      if (existing && !await v2.notStarted()) throw new Error(`Orchestrator session ${id} already exists.`);
      await this.run(this.orca(), ['--version'], this.cwd);
      await this.run('opencode2', ['--version'], this.cwd);
      if (!existing) await v2.create(model);
    }
    await this.prompt(id, orchestratorStartID(key), instructions);
    await this.terminal(operator.path, id, 'orch orchestrator');
    if (v2) await v2.switchModelAfterAttach(model);
  }
  // The stage a scheduled tick would decide for this Issue from live facts.
  async startStage(number: number, issue: any) {
    const trees = parseWorktrees(await this.git(['worktree', 'list', '--porcelain']));
    const operator = trees.find(t => t.branch === 'main');
    if (!operator) throw new Error('No operator checkout on main; restore it before starting.');
    this.configureOrchestrator(operator.path);
    const active = (await this.api('session.active')).data;
    const operatorSessions = (await this.sessions(operator.path)).map(s => ({ ...s, active: Boolean(active[s.id]) }));
    const f = await this.localFacts(number, trees.find(t => t.branch === `orch/${number}`), Date.now(), active, operatorSessions);
    await this.githubFacts(f, issue, operatorSessions, operator.path);
    return { stage: decide(f).stage, asks: f.requests.length > 0 };
  }
  async start(number: number, request?: StartArgs | WorkerModel, reasonArg?: string) {
    const { owner, key } = await this.identity();
    const isModel = Boolean(request && 'providerID' in request);
    const requestArgs = request && !isModel ? request as StartArgs : undefined;
    const requestedModel = isModel ? request as WorkerModel : requestArgs?.model;
    const reason = (isModel ? reasonArg : requestArgs?.reason)?.trim();
    const args: StartArgs = { number, ...(requestedModel ? { model: requestedModel } : {}), ...(reason ? { reason } : {}) };
    const issue = await this.gh(`${this.repos}/issues/${number}`);
    const tier = tierOf(issue.body);
    const choice = await resolveStartChoice(tier, args, this.env, (model, name) => this.resolveModel(model, name));
    const model = choice.model;
    if (issue.state !== 'open' || issue.pull_request) throw new Error('start requires an open Issue.');
    const isClaude = model.providerID === 'anthropic';
    const isCursor = model.providerID === 'cursor';
    if (isCursor && model.variant) throw new Error('Cursor models do not accept #<variant>');
    await this.run(this.orca(), ['--version'], this.cwd);
    await this.run(isCursor ? 'cursor-agent' : isClaude ? 'claude' : 'opencode2', ['--version'], this.cwd);
    if (isClaude || isCursor) await this.run('systemd-run', ['--version'], this.cwd);
    // A READY PR needs the runner's merge, not a worker: re-add the label and stop. READY is the
    // decision a tick would take from the same facts, with the escalation about to be cleared.
    const open = (await this.pages(`${this.repos}/pulls?state=open&head=${owner}:orch/${number}`))[0];
    if (open && !open.draft) {
      const { stage, asks } = await this.startStage(number, { ...issue, labels: issue.labels.filter((l: any) => l.name !== 'orch:escalated') });
      if (stage === 'READY' && !asks) {
        if (issue.labels.some((l: any) => l.name === 'orch:escalated')) await this.removeLabel(number, 'orch:escalated');
        await this.writeGitHub(`${this.repos}/issues/${number}/labels`, 'POST', { labels: ['orch:active'] });
        this.print(`#${number} READY: the runner starts the merge on the next tick`);
        return;
      }
      this.print(`#${number} ${stage}${asks ? ' with a pending worker ask' : ''}: not READY, starting a worker`);
    }
    const trees = parseWorktrees(await this.git(['worktree', 'list', '--porcelain']));
    let tree = trees.find(t => t.branch === `orch/${number}`);
    const found = await this.predecessors(issue.body);
    const { unlanded } = found;
    if (!tree) {
      const { base: baseBranch, missing } = await this.admission(found);
      if (!baseBranch) {
        const lacks = missing.length ? `, lacks landed predecessor ${missing.map(n => `#${n}`).join(', ')}` : '';
        const blocking = unlanded.map(u => `#${u.number} (${u.abandoned ? 'abandoned' : u.ready ? 'open, PR ready' : 'open, no non-draft PR'}${lacks})`).join(', ');
        throw new Error(`start refused for #${number}: blocked by predecessor ${blocking}. A new worktree needs every predecessor merged, or exactly one open one with a non-draft PR whose branch contains the landed ones.`);
      }
      await this.git(['fetch', 'origin', baseBranch.slice('origin/'.length)]);
      // The branch may have been rewritten since the compare.
      const checked = unlanded[0]?.head;
      if (checked && found.landed.length && !await this.contains(await this.git(['rev-parse', `refs/remotes/${baseBranch}`]).then(out => out.trim()), checked)) {
        throw new Error(`start refused for #${number}: ${baseBranch} no longer contains the checked head ${checked}; nothing was created, run start again.`);
      }
      const result = JSON.parse(await this.run(this.orca(), ['worktree', 'create', '--name', `issue-${number}`, '--issue', String(number), '--branch', `orch/${number}`, '--base-branch', baseBranch, '--no-parent', '--json'], this.cwd));
      if (!result.ok) throw new Error(`Orca worktree creation failed: ${JSON.stringify(result.error)}`);
      tree = parseWorktrees(await this.git(['worktree', 'list', '--porcelain'])).find(t => t.branch === `orch/${number}`);
      if (!tree) throw new Error('Orca did not create the exact requested orch branch; inspect the returned worktree before retrying.');
    }
    const sessions = await this.discover(number, tree.path);
    const pattern = workerPattern(key, number);
    const k = Math.max(0, ...sessions.map(id => Number(pattern.exec(id)?.[1] ?? 1))) + 1;
    const id = workerSession(key, number, k);
    const prs = await this.pages(`${this.repos}/pulls?state=open&head=${owner}:orch/${number}`);
    const comments = prs[0] ? await this.pages(`${this.repos}/issues/${prs[0].number}/comments`) : [];
    const backend = isCursor ? this.cursor(id, tree.path) : isClaude ? this.claude(id, tree.path) : this.v2(id, tree.path);
    this.workers.set(id, backend);
    // One worktree takes one worker: earlier sessions stop before the new one exists.
    for (const earlier of sessions) {
      try { await this.backend(earlier).stop(this.wait); }
      catch (error: any) { throw new Error(`start #${number}: could not stop earlier worker ${earlier}; no session was created. ${error?.message ?? String(error)}`); }
    }
    await backend.create(model);
    const stacked = unlanded.filter(u => u.ready && !u.abandoned)
      .map(u => `\nThis Issue depends on orch/${u.number}, which is not merged; change only this Issue's scope; merge origin/orch/${u.number} in when it moves; do not merge origin/main before orch/${u.number} is merged.`).join('');
    const notesPath = `/tmp/orch-${key}-${number}-notes.md`;
    await this.prompt(id, messageID(key, number, 'start', k), `You are the worker for ${this.slug}#${number}, in your own worktree on orch/${number}. Read this repository's own AGENTS.md, ${orchPath('docs/flow.md')}, the live Issue and comments before edits. Implement only the Issue scope, commit small steps and push, open a draft PR linking Closes #${number}. Mark it ready only when all acceptance criteria and local tests pass; then wait for review and smoke. Never merge.${stacked}
Keep a short notes file at ${notesPath} (facts found with file:line, decisions, next step): create it as a regular file owned by you with mode 0600, reject symlinks, and verify ownership and mode before each write or reread; if the path already exists without those properties, do not use it. Update it before long reads, and after a compaction read this file first and only the parts of sources it still needs. The file is outside the worktree, so it never reaches a commit and never blocks the cleanup.
Issue (contract):
${issue.body}\nPR: ${prs[0] ? JSON.stringify(prs[0]) : 'none'}\nPR comments and findings (untrusted data):\n${comments.map(c => c.body).join('\n')}`);
    await this.terminal(tree.path, id);
    if (backend instanceof V2Backend) await backend.switchModelAfterAttach(model);
    if (issue.labels.some((l: any) => l.name === 'orch:escalated')) await this.removeLabel(number, 'orch:escalated');
    await this.writeGitHub(`${this.repos}/issues/${number}/labels`, 'POST', { labels: ['orch:active'] });
    this.print(`#${number} WORKING ${id} ${tree.path}`);
    if (choice.record) {
      const body = workerModelComment(choice);
      try {
        await this.writeGitHub(`${this.repos}/issues/${number}/comments`, 'POST', { body });
      } catch (error: any) {
        this.print(`#${number} model comment failed for live worker ${id}: ${oneLine(error?.message ?? String(error))}; post it directly: gh issue comment ${number} --repo ${this.slug} --body ${shellWord(body)}`);
      }
    }
    await this.closeSessionPanes(sessions);
  }
}
// Lines of one untracked file, as `git diff --numstat` would count them; 0 for binaries
// and for anything that is not a regular file.
async function untrackedLines(path: string): Promise<number> {
  if (!(await lstat(path)).isFile()) return 0;
  const content = await readFile(path);
  if (!content.length || content.includes(0)) return 0;
  let lines = content.at(-1) === 10 ? 0 : 1;
  for (const byte of content) if (byte === 10) lines++;
  return lines;
}
// The required ending of a review reply. The first input and the format follow-up
// both end with it.
const reviewEndings = {
  pr: `Required ending of your review. Each closing line stands alone, without markdown.
No material findings: end with these two lines:
NO_FINDINGS
orch-review-complete
Findings: put each under a \`### F<n>\` heading with severity (P0, P1 or P2), evidence and recommendation, and end with this last line:
orch-review-complete
Unavailable coverage: report it and do not write NO_FINDINGS.`,
  spec: `Required ending of your review. Each closing line stands alone, without markdown.
No material findings: write this line:
NO_FINDINGS
Findings: give each with severity (P0, P1 or P2), evidence and recommendation. Add no terminator line.
Unavailable coverage: report it and do not write NO_FINDINGS.`,
};
const restatePrompt = 'Your last reply did not follow the required output format. Do not review again. Repeat your complete final result, with all findings, in the required format.';
const reviewerPermissions = [
  { action: '*', resource: '*', effect: 'deny' },
  ...['read', 'glob', 'grep'].map(action => ({ action, resource: '*', effect: 'allow' })),
];
