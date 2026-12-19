import { workerPattern } from './project.ts';

export type Stage = 'WORKING' | 'CI' | 'REVIEW' | 'FIXING' | 'SMOKE' | 'READY' | 'HELD' | 'MERGED' | 'ESCALATED';
// `failure` is set when the session's last idle failed; `limit` marks a provider usage limit.
export type Failure = { reason: string; limit: boolean };
export type Session = { id: string; active: boolean; created: number; idle?: number; failure?: Failure };
export type Request = { id: string; session: string; text: string };
export type Review = { head: string; reviewer: string; round: number; result: 'FINDINGS' | 'NO_FINDINGS'; text: string };
export type Smoke = { id?: number; head: string; result: 'PASS' | 'FAIL' | 'BLOCKED'; text: string };
export type Facts = {
  number: number; now: number; key: string; flow: string; tier: 'T1' | 'T2' | 'T3';
  worker?: Session; workerIDs?: string[]; workerFallback?: string; merge?: Session; mergeNext?: boolean; requests: Request[];
  localHead?: string; commitTime?: number; seen: string[];
  pr?: { number: number; head: string; draft: boolean; merged: boolean; behind: boolean; conflict: boolean };
  ci: 'pending' | 'success' | 'failure'; ciFailures?: string[]; reviews: Review[]; smokes: Smoke[];
  statuses: Record<string, string>; escalated?: boolean; mergeGate?: boolean; mergeReleases?: string[]; escalatedSmokeReports?: number[]; smokeStarted?: boolean; smokeNotApplicable?: boolean;
};
export type Action =
  | { kind: 'none' }
  | { kind: 'notify'; id: string; text: string }
  | { kind: 'prompt'; id: string; text: string }
  | { kind: 'review'; round: number; reviewers: string[] }
  | { kind: 'merge' }
  | { kind: 'finish' }
  | { kind: 'escalate'; reason: string; smokeReport?: number };
export type Decision = { stage: Stage; action: Action };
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
export function orchestratorWakeText(w: OrchestratorWake): string {
  return w.kind === 'stale'
    ? `orch-notify #0 orchestrator-stale ${w.session} ${w.entry}; next: check the orch orchestrator pane`
    : `orch-notify #0 orchestrator-${w.kind} ${w.session}; next: orchestrator-start`;
}
export type QueueIssue = { number: number; title: string; state: string; labels: { name: string }[]; pull_request?: unknown };
export function queueNotice(key: string, issues: QueueIssue[], activeCount: number, seen: string[]): Action {
  const ready = issues.filter(i => i.state === 'open' && !i.pull_request && i.labels.some(l => l.name === 'orch:ready') && !i.labels.some(l => ['orch:active', 'orch:escalated'].includes(l.name))).sort((a, b) => a.number - b.number);
  if (activeCount >= 2 || !ready.length) return { kind: 'none' };
  const n = notice(key, 0, 'queue', `${ready.map(i => i.number).join('-')}_a${activeCount}`, ready.map(i => `#${i.number} ${i.title}`).join('; '));
  return seen.includes(n.id) ? { kind: 'none' } : n;
}

// These candidates also drive the free, local/V2-only read schedule.
export function noticeCandidates(f: Pick<Facts, 'key' | 'number' | 'now' | 'requests' | 'worker' | 'workerFallback' | 'localHead' | 'commitTime'>) {
  const notices: { kind: string; key: string | number; text: string }[] = [];
  for (const r of f.requests) notices.push({ kind: 'asks', key: r.id, text: `${r.session}: ${r.text}` });
  const w = f.worker;
  if (w && !w.active && w.idle !== undefined) {
    const failed = w.failure ? `; failed ${w.failure.reason}` : '';
    const relaunch = w.failure?.limit && f.workerFallback ? `; usage limit: relaunch with start ${f.number} --model ${f.workerFallback}` : '';
    notices.push({ kind: 'stopped', key: w.idle, text: `${w.id} idle since ${w.idle}${failed}${relaunch}` });
  }
  if (w?.active && f.localHead && f.commitTime !== undefined) {
    const periods = Math.floor((f.now - Math.max(f.commitTime, w.created)) / period);
    if (periods >= 1) notices.push({ kind: 'no-progress', key: `${f.localHead}_${periods}`, text: `${w.id} active; HEAD ${f.localHead}; ${periods * 20} minutes without a new head` });
  }
  return notices.map(n => ({ ...n, id: messageID(f.key, f.number, n.kind, n.key) }));
}

export function shouldReadGitHub(f: Pick<Facts, 'key' | 'number' | 'now' | 'requests' | 'worker' | 'workerFallback' | 'localHead' | 'commitTime' | 'seen'>): boolean {
  if (Math.floor(f.now / 60_000) % 5 === 0) return true;
  if (f.worker?.idle !== undefined && !f.worker.active && f.now >= f.worker.idle && f.now - f.worker.idle < 120_000) return true;
  return noticeCandidates(f).some(n => n.kind === 'asks' && !f.seen.includes(n.id));
}

export function decide(f: Facts): Decision {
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
  if (!p || p.draft) {
    d = p && f.worker && !f.worker.active && f.ci !== 'pending'
      ? prompt('WORKING', 'cidone', `CI ${f.ci} on draft PR #${p.number}, head ${p.head}; fix it, or mark the PR ready when the Issue is done.${failures ? `\n${failures}` : ''}`)
      : out('WORKING');
  }
  else if (f.ci !== 'success' && p.conflict) d = base();
  else if (f.ci === 'failure') d = prompt('FIXING', 'ci', `Fix failing CI on PR #${p.number}, head ${p.head}; push the fix.${failures ? `\n${failures}` : ''}`);
  else if (f.ci !== 'success') d = out('CI');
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
    if (!smokeStarted && (!round || incomplete)) {
      const next = round || 1;
      const done = f.reviews.filter(r => r.round === next && r.head === p.head);
      const missing = reviewers.filter(name => !done.some(r => r.reviewer === name));
      d = out('REVIEW', { kind: 'review', round: next, reviewers: missing });
    } else if (!smokeStarted && current && findings && !(f.seen.includes(workerPromptID(f, `review_${round}`, p.head)) && !f.worker?.active && !f.worker?.failure)) {
      // Prompted and the worker went cleanly idle without a new head: findings are handled; fall through to smoke.
      d = prompt('FIXING', `review_${round}`, `Apply round ${round} orch-review findings on PR #${p.number} (head ${p.head}); push fixes, or decline findings with a one-line PR comment.`);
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
      if (f.mergeGate && !f.mergeReleases?.includes(p.head)) {
        const n = notice(f.key, f.number, 'held', p.head, `Issue #${f.number} PR #${p.number} head ${p.head} is held by orch:merge-gate. Release condition is in the Issue Decisions. To release, post this PR comment as an authorized author: "orch-merge-release" on the first line, then "head-sha: ${p.head}" on the second.`);
        d = out('HELD', f.seen.includes(n.id) ? none : n);
      } else d = out('READY', { kind: 'merge' });
    }
    else if (f.merge.active) d = out('READY');
    // A usage limit moves to the next configured merge model; any other stop escalates.
    else if (f.merge.failure?.limit && f.mergeNext) d = out('READY', { kind: 'merge' });
    else d = out('ESCALATED', { kind: 'escalate', reason: `Merge session ${f.merge.id} stopped${f.merge.failure ? ` (failed ${f.merge.failure.reason})` : ''} but PR is not merged; orchestrator must inspect.` });
    // A posted review whose status write was interrupted needs only status repair.
    if (d.stage !== 'REVIEW' && last.some(r => r.head === p.head && f.statuses[`orch-review/${r.reviewer}`] !== (r.result === 'NO_FINDINGS' ? 'success' : 'failure'))) {
      d = out('REVIEW', { kind: 'review', round, reviewers: [] });
    }
  }
  const notices = noticeCandidates(f);
  // A pending question blocks the ordinary action even after it was noticed.
  const asks = notices.filter(n => n.kind === 'asks');
  const eligible = asks.length ? asks : notices.filter(n => n.kind === 'no-progress' || (n.kind === 'stopped' && d.action.kind === 'none' && ['WORKING', 'FIXING', 'SMOKE'].includes(d.stage)));
  const n = eligible.find(n => !f.seen.includes(n.id));
  if (n) return out(d.stage, { kind: 'notify', id: n.id, text: `orch-notify #${f.number} ${n.kind} ${n.key}\n${n.text}` });
  if (asks.length) return out(d.stage);
  return d;
}

// A merge-train candidate: the pre-notice decision would be `merge` if the PR were
// neither behind nor conflicting. Marking every notice ID seen suppresses the notice
// override (no-progress and stopped never remove a candidate), while a pending asks
// request still blocks merge itself.
export function trainCandidate(f: Facts): boolean {
  if (!f.pr) return false;
  const d = decide({ ...f, seen: [...f.seen, ...noticeCandidates(f).map(n => n.id)], pr: { ...f.pr, behind: false, conflict: false } });
  return d.action.kind === 'merge';
}
