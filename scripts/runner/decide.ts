import { shellWord, workerPattern } from './project.ts';
import { reviewFindings, parseDecisionDeclines } from './github.ts';

export type Stage = 'WORKING' | 'CI' | 'REVIEW' | 'FIXING' | 'SMOKE' | 'SPEC' | 'READY' | 'HELD' | 'MERGED' | 'ESCALATED';
// `failure` is set when the session's last idle failed; `limit` marks a provider usage limit.
// `reset` is set for a Claude usage limit the runner waits out (docs/runner.md, Claude usage limits):
// the reset time and the UUID of the limit entry.
export type LimitReset = { at: number; entry: string };
export type Failure = { reason: string; limit: boolean; reset?: LimitReset };
export type Session = { id: string; active: boolean; created: number; idle?: number; outcome?: string; lastMessageId?: string; metadata?: Record<string, any>; stopHeld?: boolean; failure?: Failure };
export type Request = { id: string; session: string; text: string };
// One delivered user message to a worker; `at` is missing when its time cannot be read.
export type WorkerMessage = { id: string; at?: number };
// `prompt` is the step start: the newest runner prompt whose time could be read. `others`
// counts the messages after that prompt (every non-runner message when there is none).
export type Step = { prompt?: { id: string; at: number }; others: number; newest?: number };
export type Review = { head: string; reviewer: string; round: number; result: 'FINDINGS' | 'NO_FINDINGS'; text: string; id?: number; created_at?: string };
export type Finding = { reviewer: string; id: string; severity: string };
export type DispositionLine = { reviewer: string; id: string; severity: string; kind: 'fixed' | 'declined'; reason?: string };
export type FindingsComment = { id?: number; created_at?: string; round: number; lines: DispositionLine[] };
export type DecisionComment = { id?: number; created_at?: string; body: string };
export type Smoke = { id?: number; head: string; result: 'PASS' | 'FAIL' | 'BLOCKED'; text: string };
export type SpecReview = { reviewer: 'gpt' | 'opus' | 'third'; round: number; model?: string; skipped?: boolean; text: string };
export type SpecEditor = { round: number; text: string };
export type SpecLens = { round: number; result: 'ready' | 'questions'; text: string };
export type SpecUnit = { id: string; stage: 'editor' | 'lens'; round: number; exists: boolean; active: boolean; final?: string; attempt2: boolean; limit?: LimitReset };
export type SpecState = { reviews: SpecReview[]; editors: SpecEditor[]; lenses: SpecLens[]; round: number; unit?: SpecUnit };
export type Facts = {
  number: number; now: number; key: string; flow: string; tier: 'T1' | 'T2' | 'T3';
  worker?: Session; step?: Step; workerIDs?: string[]; workerFallback?: string; merge?: Session; mergeNext?: boolean; requests: Request[];
  // Completed compactions since the later of the last commit and the step start; undefined is unknown.
  compactions?: number; localHead?: string; commitTime?: number; seen: string[];
  pr?: { number: number; head: string; draft: boolean; merged: boolean; behind: boolean; conflict: boolean };
  ci: 'pending' | 'success' | 'failure'; ciFailures?: string[]; reviews: Review[]; smokes: Smoke[];
  unlanded?: Predecessor[];
  // Landed predecessors whose merge commit the idle worker's branch lacks; set only once all have landed.
  lacks?: number[];
  statuses: Record<string, string>; escalated?: boolean; mergeGate?: boolean; mergeReleases?: string[]; escalatedSmokeReports?: number[]; smokeStarted?: boolean; smokeNotApplicable?: boolean;
  findingsComments?: FindingsComment[]; decisions?: DecisionComment[]; architectWakes?: string[];
  spec?: SpecState;
};
export type Action =
  | { kind: 'none' }
  | { kind: 'notify'; id: string; text: string }
  | { kind: 'prompt'; id: string; text: string }
  | { kind: 'review'; round: number; reviewers: string[] }
  | { kind: 'spec-review'; round: number; reviewers: string[] }
  | { kind: 'spec-prompt'; stage: 'editor' | 'lens'; round: number; attempt: 1 | 2 }
  | { kind: 'spec-resume'; session: string; id: string; text: string }
  | { kind: 'spec-record'; stage: 'editor' | 'lens'; round: number; text: string; result?: 'ready' | 'questions' }
  | { kind: 'spec-ready' }
  | { kind: 'spec-escalate'; round: number; questions?: string; reason?: string }
  | { kind: 'merge' }
  | { kind: 'finish' }
  | { kind: 'escalate'; reason: string; smokeReport?: number };
export type DeclineWake = { basis: string; text: string; marker: string };
export type Decision = { stage: Stage; action: Action; wake?: DeclineWake };
const period = 20 * 60_000;
// `key` is the project key; every message ID carries it because V2 message IDs are global.
export const messageID = (key: string, n: number, kind: string, suffix: string | number) => `msg_${key}_${n}_${kind}_${suffix}`;
// The suffix of a per-attempt message ID: attempt 1 keeps the plain suffix and attempt k >= 2
// appends `_k`, as the session names do. A V2 message ID is a global primary key, so an ID
// already used in another session is rejected with HTTP 409.
export const attemptSuffix = (suffix: string, k: number) => k === 1 ? suffix : `${suffix}_${k}`;
// The ID of a prompt to the current worker for one head (`ci`, `smoke`, `base`, ...). A relaunched
// worker is a new session that is prompted again for the same head, so the ID carries the worker
// attempt; attempt 1 keeps today's ID.
export const workerPromptID = (f: Pick<Facts, 'key' | 'number' | 'worker'>, kind: string, head: string) =>
  messageID(f.key, f.number, kind, attemptSuffix(head, Number(workerPattern(f.key, f.number).exec(f.worker?.id ?? '')?.[1] ?? 1)));
// Spec editor and lens prompts use the same attempt suffix: attempt 1 starts the unit,
// attempt 2 resumes the same session after an unparseable stop.
export const specPromptID = (key: string, n: number, stage: 'editor' | 'lens', round: number, attempt = 1) =>
  messageID(key, n, 'spec', attemptSuffix(`${stage}_${round}`, attempt));
export const isSmokeStart = (key: string, n: number, id: string) => id.startsWith(messageID(key, n, 'smoke', '')) && !id.startsWith(messageID(key, n, 'smoke_fix', ''));
export function notice(key: string, number: number, kind: string, suffix: string | number, facts: string): Extract<Action, { kind: 'notify' }> {
  return { kind: 'notify', id: messageID(key, number, kind, suffix), text: `orch-notify #${number} ${kind} ${suffix}\n${facts.replace(/\s*\n\s*/g, ' ')}` };
}
// Orchestrator health wakes are stateless: each condition wakes only on the one
// scheduled tick whose fact age falls in a recurring 5-minute window.
const minute = 60_000;
export const orchestratorStartID = (key: string) => `msg_${key}_orchestrator_start`;
export const isOrchestratorSay = (key: string, id: string | undefined) => id?.startsWith(messageID(key, 0, 'say', '')) ?? false;
// Minutes 0-4 of each hour; only the minute :00 tick is scheduled in that range.
export const missingWindow = (now: number) => Math.floor(now / minute) % 60 < 5;
// [start + 60k, start + 5 + 60k) minutes, k >= 0.
export const inAgeWindow = (age: number, startMinutes: number) => {
  const offset = age - startMinutes * minute;
  return offset >= 0 && offset % (60 * minute) < 5 * minute;
};
export type OrchestratorWake = { kind: 'missing' | 'not-started'; session: string } | { kind: 'stale'; session: string; entry: string };
// The one message that resumes a session whose turn a usage limit ended; `n` is 0 for the
// orchestrator. The entry UUID makes it one resume per limited turn.
export const resumePrompt = (key: string, n: number, entry: string) => ({
  id: messageID(key, n, 'resume', entry),
  text: 'The usage limit that ended your last turn has reset. Continue the interrupted work, including messages that got no answer.',
});
export function orchestratorWakeText(w: OrchestratorWake): string {
  return w.kind === 'stale'
    ? `orch-notify #0 orchestrator-stale ${w.session} ${w.entry}; next: check the orch orchestrator pane`
    : `orch-notify #0 orchestrator-${w.kind} ${w.session}; next: orchestrator-start`;
}
export type QueueIssue = { number: number; title: string; state: string; labels: { name: string }[]; pull_request?: unknown };
// A predecessor that has not landed (docs/flow.md, Dependent Issues); `ready` means it has a non-draft open PR.
export type Predecessor = { number: number; abandoned: boolean; ready: boolean; head?: string };
// A merged PR of a predecessor: its head and its merge commit.
export type Landing = { number: number; head: string; merge?: string };
// The base of a new worker worktree, or `undefined` when `start` must refuse it.
export function admissionBase(unlanded: Predecessor[]): string | undefined {
  if (!unlanded.length) return 'origin/main';
  const [only, ...more] = unlanded;
  return !more.length && !only.abandoned && only.ready ? `origin/orch/${only.number}` : undefined;
}

export function queueCandidates<T extends QueueIssue>(issues: T[]): T[] {
  return issues.filter(i => i.state === 'open' && !i.pull_request && i.labels.some(l => l.name === 'orch:ready') && !i.labels.some(l => ['orch:active', 'orch:escalated'].includes(l.name)));
}

export function queueNotice(key: string, issues: QueueIssue[], activeCount: number, seen: string[]): Action {
  const ready = queueCandidates(issues).sort((a, b) => a.number - b.number);
  if (!ready.length) return { kind: 'none' };
  const n = notice(key, 0, 'queue', `${ready.map(i => i.number).join('-')}_a${activeCount}`, ready.map(i => `#${i.number} ${i.title}`).join('; '));
  return seen.includes(n.id) ? { kind: 'none' } : n;
}

// Any runner message ID for the Issue except `say`, which must not postpone a wake.
export const isRunnerPrompt = (key: string, n: number, id: string) => id.startsWith(`msg_${key}_${n}_`) && !id.startsWith(messageID(key, n, 'say', ''));
// `messages` are in chronological order.
export function stepOf(key: string, n: number, messages: WorkerMessage[]): Step {
  const i = messages.findLastIndex(m => isRunnerPrompt(key, n, m.id));
  const prompt = messages[i];
  const others = messages.slice(i + 1);
  const times = others.flatMap(m => m.at === undefined ? [] : [m.at]);
  return { ...(prompt?.at === undefined ? {} : { prompt: { id: prompt.id, at: prompt.at } }), others: others.length, ...(times.length ? { newest: Math.max(...times) } : {}) };
}
// The clocks of an active worker. Without a readable step prompt both start at worker creation.
export function workerClocks(f: Pick<Facts, 'now' | 'worker' | 'step' | 'localHead' | 'commitTime'>) {
  const w = f.worker;
  if (!w?.active || !f.localHead || f.commitTime === undefined) return;
  const start = f.step?.prompt?.at ?? w.created;
  return { start, step: f.now - start, head: f.now - Math.max(start, f.commitTime) };
}
const headWakes = [60, 120], stepWakes = [120, 240];
export type ProgressWake = { head: string; step: string; headClock?: number; stepClock?: number };
// The architect wake due now: per clock the highest passed threshold, unless a sent wake
// covers it (head clock: same head and step; step clock: same step).
export function progressWake(f: Facts, sent: ProgressWake[]): ProgressWake | undefined {
  const clocks = workerClocks(f);
  if (!clocks || f.requests.length || f.escalated || f.pr?.merged) return;
  const head = f.localHead!, step = f.step?.prompt?.id ?? f.worker!.id;
  const due = (elapsed: number, thresholds: number[], covered: (s: ProgressWake) => number | undefined) => {
    const passed = thresholds.filter(t => elapsed >= t * minute).at(-1);
    return passed === undefined || sent.some(s => (covered(s) ?? 0) >= passed) ? undefined : passed;
  };
  const headClock = due(clocks.head, headWakes, s => s.head === head && s.step === step ? s.headClock : undefined);
  const stepClock = due(clocks.step, stepWakes, s => s.step === step ? s.stepClock : undefined);
  if (headClock === undefined && stepClock === undefined) return;
  return { head, step, ...(headClock === undefined ? {} : { headClock }), ...(stepClock === undefined ? {} : { stepClock }) };
}
// IDs and numbers only: project repositories may be public.
export const progressMarker = (w: ProgressWake) => [
  'orch-progress-wake', `head: ${w.head}`, `step: ${w.step}`,
  ...(w.headClock === undefined ? [] : [`head-clock: ${w.headClock}`]),
  ...(w.stepClock === undefined ? [] : [`step-clock: ${w.stepClock}`]),
].join('\n');
// A fact left undefined could not be read.
export type ProgressFacts = {
  stage: Stage; cli: string; model?: string; lines?: number; edited?: number | 'none'; commits?: number; dependents?: number[];
};
const known = (value: string | number | undefined) => value ?? 'unknown';
const isoTime = (at: number | undefined) => at === undefined ? 'unknown' : new Date(at).toISOString();
export function progressWakeText(f: Facts, p: ProgressFacts): string {
  const clocks = workerClocks(f)!;
  const minutes = (ms: number) => `${Math.floor(ms / minute)}m`;
  const messages = !f.step ? 'unknown' : !f.step.others ? '0' : `${f.step.others}, newest ${isoTime(f.step.newest)}`;
  const dependents = !p.dependents ? 'unknown' : p.dependents.map(n => `#${n}`).join(' ') || 'none';
  return [
    `orch-notify #${f.number} progress ${f.tier} ${p.stage} worker ${f.worker!.id} model ${known(p.model)}`,
    `head clock ${minutes(clocks.head)}, step clock ${minutes(clocks.step)}, step start ${isoTime(f.step?.prompt?.at)}`,
    `uncommitted lines ${known(p.lines)}, last edit ${typeof p.edited === 'number' ? isoTime(p.edited) : known(p.edited)}`,
    `commits since step start ${known(p.commits)}`,
    `compactions since last commit ${known(f.compactions)}`,
    `other messages since step start ${messages}`,
    `dependent Issues ${dependents}`,
    `choose continue, narrow, split, change model or relaunch`,
    `to steer: ${p.cli} say ${f.number} --now "<text>"`,
    `to relaunch or change model: ${p.cli} start ${f.number} --model <model> --reason "<text>"`,
  ].join('; ').replace(/[\r\n]+/g, ' ');
}

// These candidates also drive the free, local/V2-only read schedule.
export function noticeCandidates(f: Pick<Facts, 'key' | 'number' | 'now' | 'requests' | 'worker' | 'step' | 'workerFallback' | 'localHead' | 'commitTime' | 'compactions'>) {
  const notices: { kind: string; key: string | number; text: string; urgent?: boolean }[] = [];
  for (const r of f.requests) notices.push({ kind: 'asks', key: r.id, text: `${r.session}: ${r.text}`, urgent: true });
  const w = f.worker;
  if (w && !w.active && w.idle !== undefined) {
    const failed = w.failure ? `; failed ${w.failure.reason}` : '';
    const relaunch = w.failure?.limit && f.workerFallback ? `; usage limit: relaunch with start ${f.number} --model ${shellWord(f.workerFallback)} --reason "<text>"` : '';
    const resets = w.failure?.reset ? `; limit resets ${new Date(w.failure.reset.at).toISOString()}` : '';
    const text = `${w.id} idle since ${w.idle}${failed}${relaunch}${resets}`;
    notices.push({ kind: 'stopped', key: w.idle, text });
    // One more for a worker that stays idle, unless it waits for a known usage-limit reset.
    const idle = f.now - w.idle;
    if (idle >= 15 * minute && !(w.failure?.reset && f.now < w.failure.reset.at)) {
      notices.push({ kind: 'stopped', key: `${w.idle}_15`, text: `${text}; idle ${Math.floor(idle / minute)} minutes` });
    }
  }
  const clocks = workerClocks(f);
  if (clocks) {
    const periods = Math.floor(clocks.head / period);
    const due = `; an order is due${periods >= 3 ? '; an architect wake is due' : ''}`;
    // The step start is part of the ID: a new prompt on the same head restarts the periods.
    if (periods >= 2) notices.push({ kind: 'no-progress', key: `${f.localHead}_${clocks.start}_${periods}`, text: `${w!.id} active; HEAD ${f.localHead}; ${periods * 20} minutes without a new head${due}` });
    else if (typeof f.compactions === 'number' && f.compactions >= 3) {
      notices.push({ kind: 'no-progress', key: `${f.localHead}_${clocks.start}_0`, text: `${w!.id} active; HEAD ${f.localHead}; ${f.compactions} completed compactions since last commit`, urgent: true });
    }
  }
  return notices.map(n => ({ ...n, id: messageID(f.key, f.number, n.kind, n.key) }));
}

export function shouldReadGitHub(f: Pick<Facts, 'key' | 'number' | 'now' | 'requests' | 'worker' | 'step' | 'workerFallback' | 'localHead' | 'commitTime' | 'compactions' | 'seen'>): boolean {
  if (Math.floor(f.now / 60_000) % 5 === 0) return true;
  if (f.worker?.idle !== undefined && !f.worker.active && f.now >= f.worker.idle && f.now - f.worker.idle < 120_000) return true;
  return noticeCandidates(f).some(n => n.urgent && !f.seen.includes(n.id));
}

export type SpecPlan =
  | { kind: 'ready' }
  | { kind: 'escalate'; round: number; text: string }
  | { kind: 'review'; round: number; reviewers: string[] }
  | { kind: 'unit'; stage: 'editor' | 'lens'; round: number };
// The first missing stage of the current round, in tier order. Only T3 has an editor.
// Round >= 2 and a T2 gpt-limit round are lens-only. On T3 a skipped GPT review counts
// as that reviewer done: the round still waits for the third model, then runs the editor and the lens.
export function specPlan(tier: Facts['tier'], spec: Pick<SpecState, 'reviews' | 'editors' | 'lenses' | 'round'>): SpecPlan {
  if (tier === 'T1') return { kind: 'ready' };
  const round = Math.max(1, spec.round);
  const lens = spec.lenses.find(l => l.round === round);
  const skipped = spec.reviews.some(r => r.round === round && r.reviewer === 'gpt' && r.skipped);
  if (round >= 2 || (tier === 'T2' && skipped)) {
    if (lens) return lens.result === 'ready' ? { kind: 'ready' } : { kind: 'escalate', round, text: lens.text };
    return { kind: 'unit', stage: 'lens', round };
  }
  const reviewers = tier === 'T3' ? ['gpt', 'third'] : ['gpt'];
  const missing = reviewers.filter(name => !spec.reviews.some(r => r.round === round && r.reviewer === name));
  if (missing.length) return { kind: 'review', round, reviewers: missing };
  if (tier === 'T3' && !spec.editors.some(e => e.round === round)) return { kind: 'unit', stage: 'editor', round };
  if (lens) return lens.result === 'ready' ? { kind: 'ready' } : { kind: 'escalate', round, text: lens.text };
  return { kind: 'unit', stage: 'lens', round };
}
// Editor messages end with the Operator questions line or their list.
export function parseSpecEditorMessage(text: string | undefined): string | undefined {
  if (!text) return;
  const trimmed = text.trim();
  if (!trimmed) return;
  const lines = trimmed.split(/\r?\n/);
  let at = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (/^Operator questions:/.test(lines[i])) { at = i; break; }
  if (at < 0) return;
  const rest = lines.slice(at);
  const inline = rest[0].slice('Operator questions:'.length).trim();
  if (inline) return rest.slice(1).every(l => !l.trim()) ? trimmed : undefined;
  const list = rest.slice(1).filter(l => l.trim());
  return list.length && list.every(l => /^(?:[-*]|\d+\.)\s+/.test(l.trim())) ? trimmed : undefined;
}
// The lens result is its final line LENS-RESULT ready|questions.
export function parseSpecLensMessage(text: string | undefined): { result: 'ready' | 'questions'; text: string } | undefined {
  if (!text) return;
  const trimmed = text.trim();
  if (!trimmed) return;
  const lines = trimmed.split(/\r?\n/);
  const match = /^LENS-RESULT (ready|questions)$/.exec(lines.at(-1)!.trim());
  if (!match) return;
  return { result: match[1] as 'ready' | 'questions', text: trimmed };
}
function decideSpec(f: Facts): Decision {
  const spec = f.spec!;
  const none: Action = { kind: 'none' };
  if (spec.unit?.active) return { stage: 'SPEC', action: none };
  const plan = specPlan(f.tier, spec);
  if (plan.kind === 'ready') return { stage: 'SPEC', action: { kind: 'spec-ready' } };
  if (plan.kind === 'escalate') return { stage: 'SPEC', action: { kind: 'spec-escalate', round: plan.round, questions: plan.text } };
  if (plan.kind === 'review') return { stage: 'SPEC', action: { kind: 'spec-review', round: plan.round, reviewers: plan.reviewers } };
  // A T2 editor started before the stage was dropped may have just finished: record it before the lens.
  if (plan.stage === 'lens' && spec.unit?.stage === 'editor' && spec.unit.round === plan.round) {
    const text = parseSpecEditorMessage(spec.unit.final);
    if (text !== undefined) return { stage: 'SPEC', action: { kind: 'spec-record', stage: 'editor', round: plan.round, text } };
  }
  const unit = spec.unit && spec.unit.stage === plan.stage && spec.unit.round === plan.round ? spec.unit : undefined;
  if (!unit?.exists) return { stage: 'SPEC', action: { kind: 'spec-prompt', stage: plan.stage, round: plan.round, attempt: 1 } };
  if (unit.limit) {
    return { stage: 'SPEC', action: f.now < unit.limit.at ? none : { kind: 'spec-resume', session: unit.id, ...resumePrompt(f.key, f.number, unit.limit.entry) } };
  }
  if (plan.stage === 'editor') {
    const text = parseSpecEditorMessage(unit.final);
    if (text !== undefined) return { stage: 'SPEC', action: { kind: 'spec-record', stage: 'editor', round: plan.round, text } };
  } else {
    const parsed = parseSpecLensMessage(unit.final);
    if (parsed) return { stage: 'SPEC', action: { kind: 'spec-record', stage: 'lens', round: plan.round, text: parsed.text, result: parsed.result } };
  }
  if (!unit.attempt2) return { stage: 'SPEC', action: { kind: 'spec-prompt', stage: plan.stage, round: plan.round, attempt: 2 } };
  return { stage: 'SPEC', action: { kind: 'spec-escalate', round: plan.round, reason: `${plan.stage} produced no result` } };
}

type Timed = { id?: number; created_at?: string; seq?: number };
const timeOf = (value: Timed) => {
  const time = Date.parse(value.created_at ?? '');
  return Number.isFinite(time) ? time : undefined;
};
const compareChron = (a: Timed, b: Timed): number => {
  const at = timeOf(a), bt = timeOf(b);
  if (at !== undefined || bt !== undefined) {
    if (at === undefined) return -1;
    if (bt === undefined) return 1;
    if (at !== bt) return at < bt ? -1 : 1;
  }
  if (a.id !== undefined || b.id !== undefined) {
    if (a.id === undefined) return -1;
    if (b.id === undefined) return 1;
    if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  }
  return (a.seq ?? 0) - (b.seq ?? 0);
};
const isBlockingSeverity = (severity: string) => severity === 'P0' || severity === 'P1' || severity === 'P?';
export const reviewMissingPromptID = (f: Pick<Facts, 'key' | 'number' | 'worker'>, round: number, head: string) =>
  workerPromptID(f, `review_missing_${round}`, head);
export const declinePromptID = (f: Pick<Facts, 'key' | 'number' | 'worker'>, decision: Pick<DecisionComment, 'id' | 'created_at'>) =>
  workerPromptID(f, 'declines', String(decision.id ?? decision.created_at ?? 'decision'));

type FindingState = {
  finding: Finding; review: Review;
  line?: Pick<DispositionLine, 'kind' | 'reason'>;
  accepted: boolean; acceptedBy?: DecisionComment; acceptedByOrder?: number;
  ordered: boolean; orderedBy?: DecisionComment; orderedByOrder?: number;
  settled: boolean;
};
type BlockingDecline = { state: FindingState; reason: 'declined' | 'no disposition' | 'no new head'; note?: string };
export type DeclineAnalysis = {
  round: number; reviewedHead?: string; basis?: Timed; findings: Finding[]; states: FindingState[];
  blocking: BlockingDecline[]; ordered: FindingState[]; missingPrompt: Finding[];
  orderDecision?: DecisionComment; wake?: DeclineWake;
};
const emptyDeclineAnalysis = (): DeclineAnalysis => ({ round: 0, findings: [], states: [], blocking: [], ordered: [], missingPrompt: [] });
const findingKey = (finding: Pick<Finding, 'reviewer' | 'id'>) => `${finding.reviewer}\0${finding.id}`;

function analyzeDeclines(f: Facts): DeclineAnalysis {
  const p = f.pr;
  if (!p) return emptyDeclineAnalysis();
  const round = Math.max(0, ...f.reviews.map(r => r.round));
  if (!round) return emptyDeclineAnalysis();
  const latest = new Map<string, Review>();
  for (const review of f.reviews.filter(r => r.round === round)) latest.set(review.reviewer, review);
  const last = [...latest.values()];
  const required = f.tier === 'T3' ? ['gpt', 'opus'] : ['gpt'];
  if (!required.every(name => last.some(r => r.reviewer === name))) return emptyDeclineAnalysis();
  const findingReviews = last.filter(r => r.result === 'FINDINGS');
  if (!findingReviews.length) return emptyDeclineAnalysis();
  const reviewTimes = last.map((review, seq) => ({ review, timed: { ...review, seq } as Timed }));
  reviewTimes.sort((a, b) => compareChron(a.timed, b.timed));
  const basisReview = reviewTimes.at(-1)!.review;
  const reviewedHead = basisReview.head;
  const states: FindingState[] = findingReviews.flatMap(review => reviewFindings(review).map(finding => ({ finding, review, accepted: false, ordered: false, settled: false })));
  const byKey = new Map(states.map(state => [findingKey(state.finding), state]));
  const comments = (f.findingsComments ?? []).filter(c => c.round === round);
  const decisions = f.decisions ?? [];
  type Event = { kind: 'comment'; comment: FindingsComment; timed: Timed } | { kind: 'decision'; decision: DecisionComment; timed: Timed };
  const events: Event[] = [
    ...comments.map((comment, i) => ({ kind: 'comment' as const, comment, timed: { ...comment, seq: i + 1 } })),
    ...decisions.map((decision, i) => ({ kind: 'decision' as const, decision, timed: { ...decision, seq: 100_000 + i } })),
  ].sort((a, b) => compareChron(a.timed, b.timed));
  let basis: Timed = { ...basisReview, seq: 0 };
  let eventOrder = 0;
  for (const event of events) {
    eventOrder++;
    if (event.kind === 'comment') {
      if (compareChron(event.timed, basis) >= 0) basis = event.timed;
      for (const line of event.comment.lines) {
        const state = byKey.get(findingKey(line));
        if (!state || state.accepted) continue;
        state.line = { kind: line.kind, ...(line.reason === undefined ? {} : { reason: line.reason }) };
        state.ordered = false; state.orderedBy = undefined; state.orderedByOrder = undefined;
      }
      continue;
    }
    const decision = event.decision;
    const declines = parseDecisionDeclines(decision.body);
    if (!declines || compareChron(event.timed, basis) <= 0) continue;
    const candidates = states.filter(state => !state.accepted && (
      (state.line?.kind === 'declined' && isBlockingSeverity(state.finding.severity))
      || state.line?.kind === 'fixed'
    ));
    if (!candidates.length) continue;
    if (declines.kind === 'accepted') {
      for (const state of candidates) {
        state.accepted = true; state.acceptedBy = decision; state.acceptedByOrder = eventOrder;
        state.ordered = false; state.orderedBy = undefined; state.orderedByOrder = undefined;
      }
      continue;
    }
    let ordered = candidates;
    if (declines.names?.length && declines.names.every(name => states.some(state => state.finding.reviewer === name.reviewer && state.finding.id === name.id))) {
      ordered = [...new Set(declines.names.map(name => candidates.find(state => state.finding.reviewer === name.reviewer && state.finding.id === name.id)).filter(Boolean) as FindingState[])];
      const orderedSet = new Set(ordered);
      for (const state of candidates) if (!orderedSet.has(state)) {
        state.accepted = true; state.acceptedBy = decision; state.acceptedByOrder = eventOrder;
        state.ordered = false; state.orderedBy = undefined; state.orderedByOrder = undefined;
      }
    }
    for (const state of ordered) {
      state.ordered = true; state.orderedBy = decision; state.orderedByOrder = eventOrder;
    }
  }
  // A decision newer than the final basis also speaks for findings the worker never disposed of.
  const missingStates = states.filter(state => !state.line && !state.accepted);
  if (missingStates.length) {
    const applicable = decisions.map((decision, i) => ({ decision, timed: { ...decision, seq: 200_000 + i } as Timed }))
      .filter(({ decision, timed }) => parseDecisionDeclines(decision.body) && compareChron(timed, basis) > 0)
      .sort((a, b) => compareChron(a.timed, b.timed)).at(-1);
    if (applicable) {
      const declines = parseDecisionDeclines(applicable.decision.body)!;
      if (declines.kind === 'accepted') {
        for (const state of missingStates) {
          state.accepted = true; state.acceptedBy = applicable.decision; state.acceptedByOrder = 300_000;
        }
      } else {
        let ordered = missingStates;
        if (declines.names?.length && declines.names.every(name => states.some(state => state.finding.reviewer === name.reviewer && state.finding.id === name.id))) {
          ordered = [...new Set(declines.names.map(name => missingStates.find(state => state.finding.reviewer === name.reviewer && state.finding.id === name.id)).filter(Boolean) as FindingState[])];
          const orderedSet = new Set(ordered);
          for (const state of missingStates) if (!orderedSet.has(state)) {
            state.accepted = true; state.acceptedBy = applicable.decision; state.acceptedByOrder = 300_000;
          }
        }
        for (const state of ordered) {
          state.ordered = true; state.orderedBy = applicable.decision; state.orderedByOrder = 300_000;
        }
      }
    }
  }
  const idleClean = !f.worker?.active && !f.worker?.failure;
  const findingsPromptSeen = comments.length > 0 || f.seen.includes(workerPromptID(f, `review_${round}`, reviewedHead));
  const missingPromptSeen = f.seen.includes(reviewMissingPromptID(f, round, reviewedHead));
  const blocking: BlockingDecline[] = [];
  const ordered: FindingState[] = [];
  const missingPrompt: Finding[] = [];
  for (const state of states) {
    const headUnchanged = p.head === state.review.head;
    if (state.accepted) { state.settled = true; continue; }
    if (state.ordered) {
      ordered.push(state); state.settled = false; continue;
    }
    if (!state.line) {
      if (!findingsPromptSeen || !idleClean) { state.settled = false; continue; }
      if (!missingPromptSeen) { missingPrompt.push(state.finding); state.settled = false; continue; }
      blocking.push({ state, reason: 'no disposition' }); state.settled = false; continue;
    }
    if (state.line.kind === 'fixed') {
      if (!headUnchanged) { state.settled = true; continue; }
      state.settled = false;
      if (idleClean) blocking.push({ state, reason: 'no new head' });
      continue;
    }
    if (isBlockingSeverity(state.finding.severity)) {
      state.settled = false;
      blocking.push({ state, reason: 'declined', ...(state.line.reason === undefined ? {} : { note: state.line.reason }) });
    } else state.settled = true;
  }
  const basisId = basis.id !== undefined ? String(basis.id) : (basis.created_at ?? '');
  const basisKey = basisId || 'unknown';
  const orderedWithDecision = ordered.filter(state => state.orderedBy);
  const orderState = [...orderedWithDecision].sort((a, b) => (b.orderedByOrder ?? 0) - (a.orderedByOrder ?? 0))[0];
  const markerSeen = basisId !== '' && (f.architectWakes ?? []).includes(basisId);
  let wake: DeclineWake | undefined;
  if (blocking.length && idleClean && !markerSeen) {
    const entries = blocking.map(({ state, reason, note }) => {
      const key = `${state.finding.reviewer} ${state.finding.id} ${state.finding.severity}`;
      if (reason !== 'declined') return `${key} ${reason}`;
      const unreadable = state.finding.severity === 'P?' ? ' (unreadable severity)' : '';
      return `${key} declined${note ? `: ${note}` : ''}${unreadable}`;
    });
    wake = {
      basis: basisKey,
      marker: `orch-architect-wake ${basisKey}`,
      text: `orch-notify #${f.number} declined PR #${p.number} basis ${basisKey}: ${entries.join('; ')}; reply with an orch-architect-decision comment: declines: accepted, declines: fix, or declines: fix <reviewer> <finding id>, ...`,
    };
  }
  return {
    round, reviewedHead, basis, findings: states.map(state => state.finding), states, blocking, ordered, missingPrompt,
    ...(orderState?.orderedBy ? { orderDecision: orderState.orderedBy } : {}),
    ...(wake ? { wake } : {}),
  };
}

export function declineNeedsIssue(f: Facts): boolean {
  const analysis = analyzeDeclines(f);
  return analysis.blocking.length > 0 || analysis.ordered.length > 0;
}

function reviewStatusFromAnalysis(f: Facts, review: Review, analysis: DeclineAnalysis): { state: 'success' | 'failure'; description: string } {
  if (review.result === 'NO_FINDINGS') return { state: 'success', description: `Round ${review.round}: NO_FINDINGS` };
  const states = analysis.states.filter(state => state.review.reviewer === review.reviewer
    && state.review.round === review.round && state.review.head === review.head && state.review.text === review.text);
  if (!states.length || !states.every(state => state.settled)) return { state: 'failure', description: `Round ${review.round}: FINDINGS` };
  const accepted = states.filter(state => state.acceptedBy).sort((a, b) => (b.acceptedByOrder ?? 0) - (a.acceptedByOrder ?? 0))[0]?.acceptedBy;
  if (accepted) return { state: 'success', description: `Architect decision comment ${accepted.id ?? accepted.created_at ?? 'unknown'}` };
  return { state: 'success', description: 'only P2 declined' };
}

export function reviewStatus(f: Facts, review: Review) {
  return reviewStatusFromAnalysis(f, review, analyzeDeclines(f));
}

export function decide(f: Facts): Decision {
  if (f.spec) return decideSpec(f);
  const none: Action = { kind: 'none' };
  const out = (stage: Stage, action: Action = none): Decision => ({ stage, action });
  const prompt = (stage: Stage, reason: string, text: string): Decision => {
    const id = workerPromptID(f, reason, f.pr!.head);
    return out(stage, f.seen.includes(id) ? none : { kind: 'prompt', id, text });
  };
  let d: Decision;
  const p = f.pr;
  const base = () => prompt('FIXING', 'base', `PR #${p!.number} is behind main or conflicts. Update this branch from main, resolve conflicts, and push.`);
  const failures = (f.ciFailures ?? []).slice(0, 10).join('\n');
  if (p?.merged) return out('MERGED', { kind: 'finish' });
  if (f.escalated) return out('ESCALATED', { kind: 'finish' });
  let analysis = emptyDeclineAnalysis();
  if (!p || p.draft) {
    const landed = f.lacks?.length && f.worker && !f.worker.active ? workerPromptID(f, 'landed', f.lacks.join('-')) : undefined;
    d = landed && !f.seen.includes(landed)
      ? out('WORKING', { kind: 'prompt', id: landed, text: `${f.lacks!.map(n => `#${n}`).join(', ')} landed on main; run git fetch origin, merge origin/main and go on with the Issue.` })
      : p && f.worker && !f.worker.active && f.ci !== 'pending'
      ? prompt('WORKING', 'cidone', `CI ${f.ci} on draft PR #${p.number}, head ${p.head}; fix it, or mark the PR ready when the Issue is done.${failures ? `\n${failures}` : ''}`)
      : out('WORKING');
  } else {
    analysis = analyzeDeclines(f);
    const blocker = f.unlanded?.find(u => u.abandoned) ?? f.unlanded?.[0];
    // Merging main before the predecessor lands would put its code back into the review diff.
    if (f.ci !== 'success' && p.conflict && !blocker) d = base();
    else if (f.ci === 'failure') d = prompt('FIXING', 'ci', `Fix failing CI on PR #${p.number}, head ${p.head}; push the fix.${failures ? `\n${failures}` : ''}`);
    else if (blocker?.abandoned && (f.ci === 'success' || p.conflict)) d = out('ESCALATED', { kind: 'escalate', reason: `Predecessor #${blocker.number} was abandoned: the Issue is closed and its PRs were closed unmerged. The architect orders any rework, removes "depends on #${blocker.number}" from the Issue body, then resumes the Issue.` });
    else if (f.ci !== 'success') d = out('CI');
    else if (blocker) d = out('HELD');
    else {
      const reviewers = f.tier === 'T3' ? ['gpt', 'opus'] : ['gpt'];
      const round = Math.max(0, ...f.reviews.map(r => r.round));
      const last = [...new Map(f.reviews.filter(r => r.round === round).map(r => [r.reviewer, r])).values()];
      const complete = reviewers.every(name => last.some(r => r.reviewer === name));
      const current = last.every(r => r.head === p.head);
      const incomplete = !complete || (last.some(r => r.head === p.head) && !current);
      const findings = last.some(r => r.result === 'FINDINGS');
      const pass = f.smokeNotApplicable || f.smokes.some(s => s.result === 'PASS');
      const failure = f.smokes.filter(s => s.result !== 'PASS' && !(s.result === 'BLOCKED' && s.id !== undefined && f.escalatedSmokeReports?.includes(s.id)));
      const latestFailure = failure.at(-1);
      // Once smoke has started, its fixes never open another review round.
      const smokeStarted = f.smokeStarted || f.smokes.length > 0;
      const reviewedHead = analysis.reviewedHead ?? p.head;
      const findingsPromptID = workerPromptID(f, `review_${round}`, reviewedHead);
      const findingsPromptSeen = f.seen.includes(findingsPromptID) || (f.findingsComments ?? []).some(c => c.round === round);
      const idleClean = !f.worker?.active && !f.worker?.failure;
      const missingLine = analysis.states.some(state => !state.accepted && !state.ordered && !state.line);
      if (!smokeStarted && (!round || incomplete)) {
        const next = round || 1;
        const done = f.reviews.filter(r => r.round === next && r.head === p.head);
        const missing = reviewers.filter(name => !done.some(r => r.reviewer === name));
        d = out('REVIEW', { kind: 'review', round: next, reviewers: missing });
      } else if (!smokeStarted && findings && !findingsPromptSeen) {
        const keys = analysis.findings.map(finding => `${finding.reviewer} ${finding.id} ${finding.severity}`).join('\n');
        d = out('FIXING', {
          kind: 'prompt', id: findingsPromptID,
          text: `Apply round ${round} orch-review findings on PR #${p.number} (head ${p.head}); push fixes, or decline findings. End the turn with one new PR comment:\norch-findings\nround: ${round}\n<reviewer> <finding id> <severity>: fixed\n<reviewer> <finding id> <severity>: declined: <reason>\nFindings:\n${keys}`,
        });
      } else if (analysis.ordered.length) {
        const decision = analysis.orderDecision!;
        const id = declinePromptID(f, decision);
        const keys = analysis.ordered.map(state => `${state.finding.reviewer} ${state.finding.id} ${state.finding.severity}`).join(', ');
        d = out('FIXING', f.seen.includes(id) ? none : {
          kind: 'prompt', id,
          text: `Architect decision on declined findings (comment ${decision.id ?? 'unknown'}):\n${decision.body}\nOrdered findings: ${keys}\nApply the ordered fixes, push, and end the turn with one new orch-findings PR comment carrying a newer line for each ordered finding.`,
        });
      } else if (!smokeStarted && findings && !(findingsPromptSeen && idleClean) && (current || missingLine)) {
        // Prompted and the worker has not gone cleanly idle yet, or a missing disposition still needs its prompt.
        d = out('FIXING');
      } else if (!smokeStarted && findings && analysis.missingPrompt.length) {
        const id = reviewMissingPromptID(f, round, reviewedHead);
        const keys = analysis.missingPrompt.map(finding => `${finding.reviewer} ${finding.id} ${finding.severity}`).join(', ');
        d = out('FIXING', f.seen.includes(id) ? none : {
          kind: 'prompt', id,
          text: `Round ${round} orch-review findings on PR #${p.number} (head ${p.head}) have no disposition line for: ${keys}. End the turn with one new PR comment:\norch-findings\nround: ${round}\n<reviewer> <finding id> <severity>: fixed\n<reviewer> <finding id> <severity>: declined: <reason>`,
        });
      } else if (!pass && latestFailure?.result === 'BLOCKED') {
        d = out('ESCALATED', { kind: 'escalate', reason: `Smoke blocked: ${latestFailure.text}`, ...(latestFailure.id === undefined ? {} : { smokeReport: latestFailure.id }) });
      } else if (!pass && latestFailure?.head === p.head) {
        d = failure.length >= 2
          ? out('ESCALATED', { kind: 'escalate', reason: 'Smoke failed twice; operator decision required.' })
          : prompt('FIXING', 'smoke_fix', `Fix orch-smoke-report failure on PR #${p.number}, head ${p.head}; push the fix.`);
      } else if (!pass) {
        d = prompt('SMOKE', 'smoke', `CI is green and review is complete for PR #${p.number}, head ${p.head}. Run every Issue smoke-test-plan scenario in order in this checkout; publish orch-smoke-report as ${f.flow} specifies.`);
      } else if (p.behind || p.conflict) {
        d = base();
      } else if (!f.merge) {
        // The gate holds only the merge dispatch; every earlier branch above ran unchanged.
        const gateHold = f.mergeGate && !f.mergeReleases?.includes(p.head);
        if (gateHold) {
          const n = notice(f.key, f.number, 'held', p.head, `Issue #${f.number} PR #${p.number} head ${p.head} is held by orch:merge-gate. Release condition is in the Issue Decisions. To release, post this PR comment as an authorized author: "orch-merge-release" on the first line, then "head-sha: ${p.head}" on the second.`);
          d = out('HELD', f.seen.includes(n.id) ? none : n);
        } else if (analysis.blocking.length) {
          d = out('HELD');
        } else d = out('READY', { kind: 'merge' });
      }
      else if (f.merge.active) d = out('READY');
      // A usage limit moves to the next configured merge model; any other stop escalates.
      else if (f.merge.failure?.limit && f.mergeNext) d = out('READY', { kind: 'merge' });
      // An interrupted V2 turn with no recorded outcome may continue by itself; wait until
      // the stop has held on two consecutive ticks before escalating.
      else if (f.merge.stopHeld === false) d = out('READY');
      else d = out('ESCALATED', { kind: 'escalate', reason: `Merge session ${f.merge.id} stopped${f.merge.failure ? ` (failed ${f.merge.failure.reason})` : ''} but PR is not merged; orchestrator must inspect.` });
      // A posted review whose status write was interrupted needs only status repair.
      if (d.stage !== 'REVIEW' && last.some(r => r.head === p.head && f.statuses[`orch-review/${r.reviewer}`] !== reviewStatusFromAnalysis(f, r, analysis).state)) {
        d = out('REVIEW', { kind: 'review', round, reviewers: [] });
      }
    }
  }
  // A limited worker takes no runner prompt before the reset; a later tick derives it again. After
  // the reset the resume goes first, and only in a stage where the worker owes work.
  const owes = ['WORKING', 'FIXING', 'SMOKE'].includes(d.stage);
  const limit = f.worker && !f.worker.active ? f.worker.failure?.reset : undefined;
  if (limit && f.now < limit.at) {
    if (d.action.kind === 'prompt') d = out(d.stage);
  } else if (limit && owes) d = out(d.stage, { kind: 'prompt', ...resumePrompt(f.key, f.number, limit.entry) });
  const withWake = (decision: Decision): Decision => analysis.wake ? { ...decision, wake: analysis.wake } : decision;
  const notices = noticeCandidates(f);
  // A pending question blocks the ordinary action even after it was noticed.
  const asks = notices.filter(n => n.kind === 'asks');
  const unseen = (list: typeof notices) => list.find(n => !f.seen.includes(n.id));
  // Behind a noticed question the runner does nothing, so the late `stopped` notice still goes.
  const n = asks.length
    ? unseen(asks) ?? (owes ? unseen(notices.filter(n => n.kind === 'stopped' && String(n.key).endsWith('_15'))) : undefined)
    : unseen(notices.filter(n => n.kind === 'no-progress' || (n.kind === 'stopped' && d.action.kind === 'none' && owes)));
  if (n) return withWake(out(d.stage, { kind: 'notify', id: n.id, text: `orch-notify #${f.number} ${n.kind} ${n.key}\n${n.text}` }));
  if (asks.length) return withWake(out(d.stage));
  return withWake(d);
}

// The pre-notice decision is `merge`. Marking every notice ID seen suppresses the notice override
// (no-progress and stopped never block a merge), while a pending asks request still does.
export function readyToMerge(f: Facts): boolean {
  return decide({ ...f, seen: [...f.seen, ...noticeCandidates(f).map(n => n.id)] }).action.kind === 'merge';
}

// A merge-train candidate would be ready to merge if the PR were neither behind nor conflicting.
export function trainCandidate(f: Facts): boolean {
  return Boolean(f.pr) && readyToMerge({ ...f, pr: { ...f.pr!, behind: false, conflict: false } });
}
