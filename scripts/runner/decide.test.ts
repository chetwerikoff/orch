import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, shouldReadGitHub, messageID, queueNotice, trainCandidate, workerPromptID, reviewMissingPromptID, declinePromptID, reviewStatus, stepOf, noticeCandidates, progressWake, progressWakeText, progressMarker, admissionBase, isRunnerPrompt } from './decide.ts';
import type { Facts, SpecState, Review, DispositionLine, ProgressWake } from './decide.ts';
import { parseSpecEditorMessage, parseSpecLensMessage } from './decide.ts';
import { unfenced, reviewFindings, parseFindingsComments, parseDecisions, parseSpecComments, parseProgressWakes, predecessorNumbers, holdReason } from './github.ts';

export function facts(patch: Partial<Facts> = {}): Facts {
  return { number: 4, now: 30 * 60_000, key: 'orch', flow: '/orch/docs/flow.md', tier: 'T2', requests: [], seen: [], ci: 'success', reviews: [], smokes: [], statuses: {},
    worker: { id: 'ses_orch_4', active: true, created: 29 * 60_000 }, localHead: 'abc', commitTime: 29 * 60_000,
    pr: { number: 5, head: 'abc', draft: false, merged: false, behind: false, conflict: false }, ...patch };
}
const clean = { head: 'abc', round: 1, reviewer: 'gpt', result: 'NO_FINDINGS' as const, text: 'NO_FINDINGS' };
const reviewed = { reviews: [clean], statuses: { 'orch-review/gpt': 'success' } };
test('handled BLOCKED stays started but leaves remaining smoke failures to decide the stage', () => {
  const blocked = { id: 123, head: 'abc', result: 'BLOCKED' as const, text: 'unavailable' };
  const f = facts({ ...reviewed, smokes: [blocked], escalatedSmokeReports: [123] });
  assert.equal(decide(f).stage, 'SMOKE');
  assert.deepEqual(decide(f).action, { kind: 'prompt', id: 'msg_orch_4_smoke_abc', text: 'CI is green and review is complete for PR #5, head abc. Run every Issue smoke-test-plan scenario in order in this checkout; publish orch-smoke-report as /orch/docs/flow.md specifies.' });
  f.smokes.unshift({ head: 'abc', result: 'FAIL', text: 'real failure' });
  assert.equal(decide(f).stage, 'FIXING');
  f.smokes[0].head = 'older';
  assert.equal(decide(f).stage, 'SMOKE');
  f.escalatedSmokeReports = [];
  assert.deepEqual(decide(f).action, { kind: 'escalate', smokeReport: 123, reason: 'Smoke blocked: unavailable' });
  f.escalated = true;
  assert.equal(decide(f).stage, 'ESCALATED');
});
test('review findings prompt and missing dispositions wait before smoke', () => {
  const review: Review = { ...clean, result: 'FINDINGS', text: '### F1\n- **severity:** P2', id: 10, created_at: '2026-12-22T10:00:00Z' };
  const found = { reviews: [review], statuses: { 'orch-review/gpt': 'failure' } };
  const fresh = decide(facts(found));
  assert.equal(fresh.stage, 'FIXING');
  assert.equal(fresh.action.kind, 'prompt');
  if (fresh.action.kind !== 'prompt') return;
  assert.equal(fresh.action.id, 'msg_orch_4_review_1_abc');
  assert.match(fresh.action.text, /orch-findings\nround: 1/);
  assert.match(fresh.action.text, /gpt F1 P2/);
  assert.equal(fresh.wake, undefined);
  const seen = [fresh.action.id];
  const active = facts({ ...found, seen });
  assert.deepEqual(decide(active), { stage: 'FIXING', action: { kind: 'none' } });
  active.worker!.active = false;
  const missing = decide(active);
  assert.equal(missing.stage, 'FIXING');
  assert.equal(missing.action.kind, 'prompt');
  if (missing.action.kind === 'prompt') assert.equal(missing.action.id, 'msg_orch_4_review_missing_1_abc');
  assert.equal(missing.wake, undefined);
  active.seen.push(missing.action.id);
  const blocked = decide(active);
  assert.equal(blocked.stage, 'SMOKE');
  assert.equal(blocked.action.kind, 'prompt');
  assert.equal(blocked.wake?.basis, '10');
  assert.match(blocked.wake!.text, /gpt F1 P2 no disposition/);
  // A worker that failed mid-fix keeps the stopped notice and relaunch path instead of a wake.
  const failed = facts({ ...found, seen });
  failed.worker = { id: 'ses_orch_4', active: false, created: 0, idle: 100, failure: { reason: 'limit', limit: true } };
  const stopped = decide(failed);
  assert.equal(stopped.stage, 'FIXING');
  assert.equal(stopped.action.kind, 'notify');
  if (stopped.action.kind === 'notify') assert.match(stopped.action.text, /stopped 100/);
  assert.equal(stopped.wake, undefined);
});
test('queue notice is pure, sorted, filtered, slot-limited and deduped by ready set and active count', () => {
  const issue = (number: number, labels = ['orch:ready'], state = 'open') => ({ number, title: `Task ${number}`, state, labels: labels.map(name => ({ name })) });
  const ready = [issue(5), issue(3), issue(8, ['orch:ready', 'orch:active']), issue(9, ['orch:ready', 'orch:escalated']), issue(10, ['orch:ready'], 'closed'), issue(11, []), { ...issue(12), pull_request: {} }];
  const n = queueNotice('orch', ready, 1, []);
  assert.equal(n.kind, 'notify');
  if (n.kind !== 'notify') return;
  assert.equal(n.id, 'msg_orch_0_queue_3-5_a1');
  assert.equal(n.text, 'orch-notify #0 queue 3-5_a1\n#3 Task 3; #5 Task 5');
  assert.deepEqual(queueNotice('orch', ready, 1, [n.id]), { kind: 'none' });
  for (const active of [2, 5]) assert.equal(queueNotice('orch', ready, active, []).kind, 'notify');
  assert.deepEqual(queueNotice('orch', [], 0, []), { kind: 'none' });
  assert.deepEqual(queueNotice('orch', ready, 0, [n.id]), { ...n, id: 'msg_orch_0_queue_3-5_a0', text: n.text.replace('a1', 'a0') });
  assert.deepEqual(queueNotice('orch', [issue(3)], 1, [n.id]), { ...n, id: 'msg_orch_0_queue_3_a1', text: 'orch-notify #0 queue 3_a1\n#3 Task 3' });
});
test('draft CI-done is idle-only, once per head, and precedes stopped notices', () => {
  for (const ci of ['success', 'failure'] as const) {
    const f = facts({ ci, worker: { id: 'ses_orch_4', active: false, created: 0, idle: 100 } });
    f.pr!.draft = true;
    const d = decide(f);
    assert.equal(d.stage, 'WORKING'); assert.equal(d.action.kind, 'prompt');
    if (d.action.kind !== 'prompt') continue;
    assert.equal(d.action.id, 'msg_orch_4_cidone_abc');
    assert.match(d.action.text, new RegExp(`CI ${ci}.*head abc`));
    assert.match(d.action.text, /fix it, or mark the PR ready when the Issue is done/);
    f.seen.push(d.action.id);
    assert.notEqual(decide(f).action.kind, 'prompt');
    f.pr!.head = 'new'; assert.equal(decide(f).action.kind, 'prompt');
    f.ci = 'pending'; assert.notEqual(decide(f).action.kind, 'prompt');
    f.ci = ci; f.worker!.active = true; assert.equal(decide(f).action.kind, 'none');
    f.worker = undefined; assert.equal(decide(f).action.kind, 'none');
  }
});
test('draft CI-done still respects pending questions', () => {
  const f = facts({ now: 10 * 60_000, worker: { id: 'ses_orch_4', active: false, created: 0, idle: 100 },
    requests: [{ id: 'form_1', session: 'ses_orch_4', text: 'question' }] });
  f.pr!.draft = true;
  assert.equal(decide(f).action.kind, 'notify');
  f.seen.push(messageID('orch', 4, 'asks', 'form_1'));
  assert.equal(decide(f).action.kind, 'none');
});
test('a conflicting PR gets the base prompt before CI; behind alone waits for CI', () => {
  const f = facts({ ci: 'pending', pr: { ...facts().pr!, conflict: true } });
  const d = decide(f);
  assert.equal(d.stage, 'FIXING');
  assert.deepEqual(d.action, {
    kind: 'prompt',
    id: 'msg_orch_4_base_abc',
    text: 'PR #5 is behind main or conflicts. Update this branch from main, resolve conflicts, and push.',
  });
  if (d.action.kind !== 'prompt') return;
  f.seen.push(d.action.id);
  assert.deepEqual(decide(f), { stage: 'FIXING', action: { kind: 'none' } });
  const behind = facts({ ci: 'pending', pr: { ...facts().pr!, behind: true } });
  assert.deepEqual(decide(behind), { stage: 'CI', action: { kind: 'none' } });
});
test('admitted worker, draft, pending and failing CI', () => {
  assert.equal(decide(facts({ pr: undefined })).stage, 'WORKING');
  const f = facts(); f.pr!.draft = true;
  assert.equal(decide(f).stage, 'WORKING');
  assert.deepEqual(decide(facts({ ci: 'pending' })), { stage: 'CI', action: { kind: 'none' } });
  const d = decide(facts({ ci: 'failure' }));
  assert.equal(d.stage, 'FIXING'); assert.equal(d.action.kind, 'prompt');
  if (d.action.kind === 'prompt') assert.equal(decide(facts({ ci: 'failure', seen: [d.action.id] })).action.kind, 'none');
});
test('review outage retries, clean advances, status repair and stale head', () => {
  assert.deepEqual(decide(facts()), decide(facts()));
  assert.deepEqual(decide(facts()).action, { kind: 'review', round: 1, reviewers: ['gpt'] });
  assert.deepEqual(decide(facts({ tier: 'T3' })).action, { kind: 'review', round: 1, reviewers: ['gpt', 'opus'] });
  assert.equal(decide(facts(reviewed)).stage, 'SMOKE');
  assert.deepEqual(decide(facts({ reviews: [clean] })).action, { kind: 'review', round: 1, reviewers: [] });
  assert.equal(decide(facts({ ...reviewed, tier: 'T3', reviews: [{ ...clean, head: 'old' }, { ...clean, reviewer: 'opus', head: 'old' }] })).stage, 'SMOKE');
});
test('findings, one round per tier, partial T3 round', () => {
  for (const tier of ['T1', 'T2', 'T3'] as const) {
    const reviews = [{ ...clean, result: 'FINDINGS' as const }, ...(tier === 'T3' ? [{ ...clean, reviewer: 'opus' }] : [])];
    const f = facts({ tier, reviews, statuses: { 'orch-review/gpt': 'failure', 'orch-review/opus': 'success' } });
    assert.equal(decide(f).stage, 'FIXING');
    f.pr!.head = 'new';
    const pushed = decide(f);
    assert.equal(pushed.stage, 'FIXING');
    assert.equal(pushed.action.kind, 'prompt');
    if (pushed.action.kind === 'prompt') assert.equal(pushed.action.id, 'msg_orch_4_review_1_abc');
  }
  assert.deepEqual(decide(facts({ tier: 'T3', ...reviewed })).action, { kind: 'review', round: 1, reviewers: ['opus'] });
  const f = facts({ tier: 'T3', reviews: [{ ...clean, head: 'old', result: 'FINDINGS' }, { ...clean, reviewer: 'opus', head: 'old' }] });
  const staleFindings = decide(f);
  assert.equal(staleFindings.stage, 'FIXING');
  assert.equal(staleFindings.action.kind, 'prompt');
  if (staleFindings.action.kind === 'prompt') assert.equal(staleFindings.action.id, 'msg_orch_4_review_1_old');
});
test('smoke fixes bypass review, later heads reuse same-PR PASS, failures escalate', () => {
  const failed = { head: 'abc', result: 'FAIL' as const, text: 'failed' };
  assert.equal(decide(facts({ ...reviewed, smokes: [failed] })).stage, 'FIXING');
  assert.equal(decide(facts({ ...reviewed, smokes: [failed, failed] })).stage, 'ESCALATED');
  const f = facts({ ...reviewed, tier: 'T3', smokes: [failed] }); f.pr!.head = 'new';
  assert.equal(decide(f).stage, 'SMOKE');
  f.ci = 'pending'; assert.equal(decide(f).stage, 'CI');
  f.ci = 'success'; f.smokes.push({ head: 'older', result: 'PASS', text: 'ok' });
  assert.equal(decide(f).stage, 'READY');
  assert.equal(decide(facts({ ...reviewed, smokes: [{ ...failed, result: 'BLOCKED' }] })).stage, 'ESCALATED');
});
test('READY merge identity, drift and merged cleanup', () => {
  const f = facts({ ...reviewed, smokes: [{ head: 'abc', result: 'PASS', text: 'ok' }] });
  assert.equal(decide(f).action.kind, 'merge');
  f.merge = { id: 'ses_orch_4_merge_abc', active: true, created: f.now };
  assert.equal(decide(f).action.kind, 'none');
  f.merge.active = false; assert.equal(decide(f).action.kind, 'escalate');
  f.pr!.behind = true; assert.equal(decide(f).stage, 'FIXING');
  f.pr!.behind = false; f.pr!.conflict = true; assert.equal(decide(f).stage, 'FIXING');
  f.pr!.merged = true; assert.equal(decide(f).action.kind, 'finish');
});
test('a stopped merge session waits for a confirmed stop unless its last turn has an outcome', () => {
  const f = facts({ ...reviewed, smokes: [{ head: 'abc', result: 'PASS', text: 'ok' }] });
  f.merge = { id: 'm', active: false, created: f.now, stopHeld: false };
  assert.deepEqual(decide(f), { stage: 'READY', action: { kind: 'none' } });
  f.merge.stopHeld = true;
  assert.equal(decide(f).action.kind, 'escalate');
  f.merge = { id: 'm', active: false, created: f.now, outcome: 'succeeded' };
  assert.equal(decide(f).action.kind, 'escalate');
});
test('not-applicable smoke goes straight to READY but preserves CI, review and base guards', () => {
  const f = facts({ ...reviewed, smokeNotApplicable: true });
  assert.deepEqual(decide(f), { stage: 'READY', action: { kind: 'merge' } });
  f.ci = 'pending'; assert.equal(decide(f).stage, 'CI');
  f.ci = 'failure'; assert.equal(decide(f).stage, 'FIXING');
  f.ci = 'success'; f.pr!.behind = true;
  assert.equal(decide(f).stage, 'FIXING');
  assert.equal(decide(f).action.kind, 'prompt');
  f.pr!.behind = false; f.pr!.conflict = true;
  assert.equal(decide(f).stage, 'FIXING');
  assert.equal(decide(facts({ smokeNotApplicable: true })).stage, 'REVIEW');
  assert.equal(decide(facts({ smokeNotApplicable: true, reviews: [{ ...clean, result: 'FINDINGS' }], statuses: { 'orch-review/gpt': 'failure' } })).stage, 'FIXING');
});
test('worker inability is an asks/stopped notice, never a runner escalation', () => {
  const f = facts({ ci: 'failure', now: 10 * 60_000,
    worker: { id: 'ses_orch_4', active: false, created: 0, idle: 100 }, seen: [messageID('orch', 4, 'ci', 'abc')] });
  let d = decide(f);
  assert.equal(d.stage, 'FIXING'); assert.equal(d.action.kind, 'notify');
  if (d.action.kind === 'notify') assert.match(d.action.text, /stopped 100/);
  f.requests.push({ id: 'form_cannot_fix', session: 'ses_orch_4', text: 'Cannot fix without an operator decision' });
  d = decide(f); assert.equal(d.action.kind, 'notify');
  if (d.action.kind === 'notify') { assert.match(d.action.text, /asks form_cannot_fix/); f.seen.push(d.action.id); }
  assert.equal(decide(f).action.kind, 'none');
  f.escalated = true;
  assert.deepEqual(decide(f), { stage: 'ESCALATED', action: { kind: 'finish' } });
});
test('a prompt to a relaunched worker carries the worker attempt in its id; attempt 1 keeps today\'s id', () => {
  const promptID = (worker?: string) => { const d = decide(facts({ ...reviewed, worker: worker ? { id: worker, active: true, created: 29 * 60_000 } : undefined })); return d.action.kind === 'prompt' ? d.action.id : d.action.kind; };
  assert.equal(promptID('ses_orch_4'), 'msg_orch_4_smoke_abc');
  assert.equal(promptID(undefined), 'msg_orch_4_smoke_abc');
  assert.equal(promptID('ses_orch_4_3'), 'msg_orch_4_smoke_abc_3');
  // Only the current attempt's own copy of the prompt counts as seen.
  const f = facts({ ...reviewed, worker: { id: 'ses_orch_4_3', active: true, created: 29 * 60_000 }, seen: ['msg_orch_4_smoke_abc'] });
  assert.equal(decide(f).action.kind, 'prompt');
  f.seen.push('msg_orch_4_smoke_abc_3');
  assert.equal(decide(f).action.kind, 'none');
});
test('all notices dedupe; requests precede stopped; no-progress repeats only next period', () => {
  const f = facts({ now: 10 * 60_000, pr: undefined, worker: { id: 'ses_orch_4', active: false, created: 0, idle: 100 } });
  let d = decide(f); assert.equal(d.action.kind, 'notify');
  if (d.action.kind === 'notify') f.seen.push(d.action.id);
  assert.equal(decide(f).action.kind, 'none');
  f.requests.push({ id: 'form_1', session: 'merge', text: 'question' });
  d = decide(f); assert.equal(d.action.kind, 'notify');
  if (d.action.kind === 'notify') { assert.match(d.action.text, /asks form_1/); f.seen.push(d.action.id); }
  assert.equal(decide(f).action.kind, 'none');
  f.requests = [{ id: 'perm_1', session: 'worker', text: 'shell resources' }];
  assert.equal(decide(f).action.kind, 'notify');
  f.requests = []; f.worker!.active = true; f.worker!.created = 0; f.commitTime = 0; f.now = 40 * 60_000;
  d = decide(f); assert.equal(d.action.kind, 'notify');
  if (d.action.kind === 'notify') f.seen.push(d.action.id);
  assert.equal(decide(f).action.kind, 'none');
  f.now += 20 * 60_000; assert.equal(decide(f).action.kind, 'notify');
});
test('GitHub read schedule: fifth minute, recent idle, unseen request or early compaction only', () => {
  const f = facts(); assert.equal(shouldReadGitHub(f), true);
  f.now += 60_000; assert.equal(shouldReadGitHub(f), false);
  f.worker!.active = false; f.worker!.idle = f.now - 60_000;
  assert.equal(shouldReadGitHub(f), true);
  f.worker!.idle = f.now - 120_000; assert.equal(shouldReadGitHub(f), false);
  f.requests = [{ id: 'perm', session: 's', text: 'ask' }]; assert.equal(shouldReadGitHub(f), true);
  f.seen.push(messageID('orch', 4, 'asks', 'perm')); assert.equal(shouldReadGitHub(f), false);
  f.requests = []; assert.equal(shouldReadGitHub(f), false);
  f.worker!.active = true; delete f.worker!.idle;
  f.compactions = 3; assert.equal(shouldReadGitHub(f), true);
  const early = noticeCandidates(f).find(n => n.kind === 'no-progress')!;
  assert.match(early.text, /3 completed compactions since last commit/);
  f.seen.push(early.id); assert.equal(shouldReadGitHub(f), false);
});
test('a clean last round does not make another review due on a later head', () => {
  const f = facts({ tier: 'T3', reviews: [{ ...clean, head: 'old' }, { ...clean, reviewer: 'opus', head: 'old' }] });
  assert.equal(decide(f).stage, 'SMOKE');
  f.reviews[0].result = 'FINDINGS';
  const missing = decide(f);
  assert.equal(missing.stage, 'FIXING');
  assert.equal(missing.action.kind, 'prompt');
});
test('mixed-head partial round retries missing current-head reviewer without consuming another round', () => {
  const f = facts({ tier: 'T3', reviews: [{ ...clean, head: 'old' }, { ...clean, reviewer: 'opus' }], statuses: { 'orch-review/opus': 'success' } });
  assert.deepEqual(decide(f).action, { kind: 'review', round: 1, reviewers: ['gpt'] });
  f.reviews[0].result = 'FINDINGS';
  assert.deepEqual(decide(f).action, { kind: 'review', round: 1, reviewers: ['gpt'] });
});
test('a later same-PR PASS clears a historical smoke blocker, including after a new head', () => {
  const f = facts({ ...reviewed, smokes: [
    { head: 'old', result: 'BLOCKED', text: 'environment unavailable' },
    { head: 'abc', result: 'PASS', text: 'environment restored; passed' },
  ] });
  assert.deepEqual(decide(f), { stage: 'READY', action: { kind: 'merge' } });
  f.pr!.head = 'new';
  assert.deepEqual(decide(f), { stage: 'READY', action: { kind: 'merge' } });
  f.ci = 'pending'; assert.equal(decide(f).stage, 'CI');
  f.ci = 'failure'; assert.equal(decide(f).stage, 'FIXING');
});
test('idle workers receive unsent CI, findings and smoke work before stopped supervision', () => {
  const cases = [facts({ ci: 'failure' }),
    facts({ ...reviewed, smokes: [{ head: 'abc', result: 'FAIL', text: 'failed' }] }), facts(reviewed)];
  for (const f of cases) {
    f.now = 10 * 60_000; f.worker = { id: 'ses_orch_4', active: false, created: 0, idle: 100 };
    const work = decide(f).action;
    assert.equal(work.kind, 'prompt');
    if (work.kind !== 'prompt') continue;
    f.requests = [{ id: 'form_waiting', session: 'ses_orch_4', text: 'question' }];
    assert.equal(decide(f).action.kind, 'notify');
    f.requests = []; f.seen.push(work.id);
    const stopped = decide(f).action;
    assert.equal(stopped.kind, 'notify');
    if (stopped.kind === 'notify') { assert.match(stopped.text, /stopped 100/); f.seen.push(stopped.id); }
    assert.equal(decide(f).action.kind, 'none');
  }
});
test('train candidate is the pre-notice merge decision with behind and conflict cleared', () => {
  const pass = { head: 'abc', result: 'PASS' as const, text: 'ok' };
  const ready = (): Facts => facts({ ...reviewed, smokes: [pass] });
  assert.equal(trainCandidate(ready()), true);
  for (const patch of [{ behind: true }, { conflict: true }]) assert.equal(trainCandidate({ ...ready(), pr: { ...ready().pr!, ...patch } }), true);
  // A pending asks request excludes even once noticed; other notices never remove a candidate.
  const ask = { id: 'form_1', session: 'ses_orch_4', text: 'question' };
  assert.equal(trainCandidate(facts({ ...reviewed, smokes: [pass], requests: [ask] })), false);
  assert.equal(trainCandidate(facts({ ...reviewed, smokes: [pass], requests: [ask], seen: [messageID('orch', 4, 'asks', 'form_1')] })), false);
  assert.equal(trainCandidate(facts({ ...reviewed, smokes: [pass], worker: { id: 'ses_orch_4', active: false, created: 0, idle: 100 } })), true);
  assert.equal(trainCandidate(facts({ ...reviewed, smokes: [pass], worker: { id: 'ses_orch_4', active: true, created: 0 }, localHead: 'abc', commitTime: 0, now: 45 * 60_000 })), true);
  // Every remaining merge-blocking condition excludes.
  for (const patch of [
    { ci: 'pending' }, { escalated: true }, { smokes: [] }, { reviews: [], smokes: [] },
    { merge: { id: 'ses_orch_4_merge_abc', active: true, created: 0 } },
  ] as Partial<Facts>[]) {
    assert.equal(trainCandidate(facts({ ...reviewed, smokes: [pass], ...patch })), false, JSON.stringify(patch));
  }
  const merged = ready(); merged.pr!.merged = true;
  assert.equal(trainCandidate(merged), false);
  const draft = ready(); draft.pr!.draft = true;
  assert.equal(trainCandidate(draft), false);
  assert.equal(trainCandidate(facts({ ...reviewed, smokes: [pass], pr: undefined })), false);
});
test('merge gate holds only the merge result, once per head, and only for an unreleased exact head', () => {
  const pass = { head: 'abc', result: 'PASS' as const, text: 'ok' };
  const gated = (patch: Partial<Facts> = {}) => facts({ ...reviewed, smokes: [pass], mergeGate: true, ...patch });
  assert.deepEqual(decide(facts({ ...reviewed, smokes: [pass] })).action, { kind: 'merge' });
  const held = decide(gated());
  assert.equal(held.stage, 'HELD');
  assert.equal(held.action.kind, 'notify');
  if (held.action.kind !== 'notify') return;
  assert.equal(held.action.id, 'msg_orch_4_held_abc');
  assert.match(held.action.text, /Issue #4 PR #5 head abc.*orch-merge-release.*head-sha: abc/);
  assert.deepEqual(decide(gated({ seen: [held.action.id] })), { stage: 'HELD', action: { kind: 'none' } });
  // Earlier branches run unchanged: a held PR is still brought up to date with main.
  const behind = gated(); behind.pr!.behind = true;
  assert.equal(decide(behind).stage, 'FIXING');
  assert.equal(decide(behind).action.kind, 'prompt');
  assert.equal(decide(gated({ ci: 'pending' })).stage, 'CI');
  // A release for an older head is ignored; the current head's release leads to merge.
  assert.equal(decide(gated({ mergeReleases: ['old'] })).stage, 'HELD');
  assert.deepEqual(decide(gated({ mergeReleases: ['old', 'abc'] })), { stage: 'READY', action: { kind: 'merge' } });
  // Cutoff: an existing merge session stays READY / escalates as today.
  assert.deepEqual(decide(gated({ merge: { id: 'm', active: true, created: 0 } })), { stage: 'READY', action: { kind: 'none' } });
  assert.equal(decide(gated({ merge: { id: 'm', active: false, created: 0 } })).stage, 'ESCALATED');
  // Trains: held is not a candidate, released is.
  assert.equal(trainCandidate(gated()), false);
  assert.equal(trainCandidate(gated({ mergeReleases: ['abc'] })), true);
});


const spec = (patch: Partial<SpecState> = {}): SpecState => ({ reviews: [], editors: [], lenses: [], round: 1, ...patch });
const specFacts = (tier: Facts['tier'], state: SpecState) => facts({ tier, spec: state });
const gptReview = { reviewer: 'gpt' as const, round: 1, model: 'openai/gpt', text: 'NO_FINDINGS' };
const editorMarker = { round: 1, text: 'table\nOperator questions: none' };
test('spec decide: T1 ready, T2 review -> lens -> ready/questions', () => {
  assert.deepEqual(decide(specFacts('T1', spec())), { stage: 'SPEC', action: { kind: 'spec-ready' } });
  assert.deepEqual(decide(specFacts('T2', spec())), { stage: 'SPEC', action: { kind: 'spec-review', round: 1, reviewers: ['gpt'] } });
  const reviewed = spec({ reviews: [gptReview] });
  assert.deepEqual(decide(specFacts('T2', reviewed)), { stage: 'SPEC', action: { kind: 'spec-prompt', stage: 'lens', round: 1, attempt: 1 } });
  assert.deepEqual(decide(specFacts('T3', spec({ reviews: [gptReview, { reviewer: 'third', round: 1, text: 'NO_FINDINGS' }] }))), { stage: 'SPEC', action: { kind: 'spec-prompt', stage: 'editor', round: 1, attempt: 1 } });
  assert.deepEqual(decide(specFacts('T2', spec({ ...reviewed, lenses: [{ round: 1, result: 'ready', text: 'ok\nLENS-RESULT ready' }] }))), { stage: 'SPEC', action: { kind: 'spec-ready' } });
  assert.deepEqual(decide(specFacts('T2', spec({ ...reviewed, lenses: [{ round: 1, result: 'questions', text: 'which?\nLENS-RESULT questions' }] }))), { stage: 'SPEC', action: { kind: 'spec-escalate', round: 1, questions: 'which?\nLENS-RESULT questions' } });
  // A round that already has an editor comment still runs the lens.
  const edited = spec({ reviews: [gptReview], editors: [editorMarker] });
  assert.deepEqual(decide(specFacts('T2', edited)), { stage: 'SPEC', action: { kind: 'spec-prompt', stage: 'lens', round: 1, attempt: 1 } });
  assert.deepEqual(decide(specFacts('T2', spec({ ...edited, lenses: [{ round: 1, result: 'ready', text: 'ok\nLENS-RESULT ready' }] }))), { stage: 'SPEC', action: { kind: 'spec-ready' } });
  assert.deepEqual(decide(specFacts('T2', spec({ ...edited, lenses: [{ round: 1, result: 'questions', text: 'which?\nLENS-RESULT questions' }] }))), { stage: 'SPEC', action: { kind: 'spec-escalate', round: 1, questions: 'which?\nLENS-RESULT questions' } });
});
test('spec decide: T3 round 1 requests gpt and third only, then editor, then lens', () => {
  assert.deepEqual(decide(specFacts('T3', spec())), { stage: 'SPEC', action: { kind: 'spec-review', round: 1, reviewers: ['gpt', 'third'] } });
  const one = spec({ reviews: [gptReview] });
  assert.deepEqual(decide(specFacts('T3', one)), { stage: 'SPEC', action: { kind: 'spec-review', round: 1, reviewers: ['third'] } });
  const two = spec({ reviews: [...one.reviews, { reviewer: 'third', round: 1, text: 'NO_FINDINGS' }] });
  assert.deepEqual(decide(specFacts('T3', two)), { stage: 'SPEC', action: { kind: 'spec-prompt', stage: 'editor', round: 1, attempt: 1 } });
  const edited = spec({ ...two, editors: [editorMarker] });
  assert.deepEqual(decide(specFacts('T3', edited)), { stage: 'SPEC', action: { kind: 'spec-prompt', stage: 'lens', round: 1, attempt: 1 } });
});
test('spec decide: existing opus spec review does not gate T3 and is kept for the editor', () => {
  const opus = { reviewer: 'opus' as const, round: 1, text: 'NO_FINDINGS' };
  const partial = spec({ reviews: [gptReview, opus] });
  assert.deepEqual(decide(specFacts('T3', partial)), { stage: 'SPEC', action: { kind: 'spec-review', round: 1, reviewers: ['third'] } });
  const complete = spec({ reviews: [...partial.reviews, { reviewer: 'third', round: 1, text: 'NO_FINDINGS' }] });
  assert.deepEqual(decide(specFacts('T3', complete)), { stage: 'SPEC', action: { kind: 'spec-prompt', stage: 'editor', round: 1, attempt: 1 } });
  const parsed = parseSpecComments([{
    body: 'orch-spec-review\nreviewer: opus\nround: 1\nmodel: anthropic/opus#high\n### F1\n- **severity:** P2',
    author_association: 'OWNER',
  }]);
  assert.deepEqual(parsed.reviews.map(r => [r.reviewer, r.round, r.model, r.text]), [['opus', 1, 'anthropic/opus#high', '### F1\n- **severity:** P2']]);
});
test('spec decide: a lens marker before its round editor is ignored; lens-only rounds keep it', () => {
  const comment = (body: string) => ({ body, author_association: 'OWNER' });
  const lens = comment('orch-spec-lens\nround: 1\nresult: ready\nold\nLENS-RESULT ready');
  const editor = comment('orch-spec-editor\nround: 1\ntable\nOperator questions: none');
  const skipped = comment('orch-spec-review\nreviewer: gpt\nround: 1\nresult: skipped (gpt limit)');
  const third = comment('orch-spec-review\nreviewer: third\nround: 1\nmodel: openai/gpt\nNO_FINDINGS');
  assert.equal(parseSpecComments([lens, editor]).lenses.length, 0);
  assert.equal(parseSpecComments([editor, lens]).lenses.length, 1);
  const stale = parseSpecComments([skipped, lens, third, editor]);
  assert.equal(stale.lenses.length, 0);
  assert.deepEqual(decide(specFacts('T3', stale)), { stage: 'SPEC', action: { kind: 'spec-prompt', stage: 'lens', round: 1, attempt: 1 } });
  const round2 = parseSpecComments([comment('orch-spec-lens\nround: 2\nresult: ready\nok\nLENS-RESULT ready')]);
  assert.equal(round2.lenses.length, 1);
});
test('spec decide: T2 gpt limit skipped goes straight to lens; T3 waits for third then editor, round 2 is lens-only, active unit waits', () => {
  const skipped = spec({ reviews: [{ reviewer: 'gpt', round: 1, skipped: true, text: '' }] });
  assert.deepEqual(decide(specFacts('T2', skipped)), { stage: 'SPEC', action: { kind: 'spec-prompt', stage: 'lens', round: 1, attempt: 1 } });
  assert.deepEqual(decide(specFacts('T3', skipped)), { stage: 'SPEC', action: { kind: 'spec-review', round: 1, reviewers: ['third'] } });
  const withThird = spec({ reviews: [...skipped.reviews, { reviewer: 'third', round: 1, text: 'NO_FINDINGS' }] });
  assert.deepEqual(decide(specFacts('T3', withThird)), { stage: 'SPEC', action: { kind: 'spec-prompt', stage: 'editor', round: 1, attempt: 1 } });
  const edited = spec({ ...withThird, editors: [editorMarker] });
  assert.deepEqual(decide(specFacts('T3', edited)), { stage: 'SPEC', action: { kind: 'spec-prompt', stage: 'lens', round: 1, attempt: 1 } });
  assert.deepEqual(decide(specFacts('T3', spec({ ...skipped, round: 2 }))), { stage: 'SPEC', action: { kind: 'spec-prompt', stage: 'lens', round: 2, attempt: 1 } });
  const unit = { id: 'ses_orch_4_spec_editor_1', stage: 'editor' as const, round: 1, exists: true, active: true, attempt2: false };
  assert.deepEqual(decide(specFacts('T2', spec({ reviews: [gptReview], unit }))), { stage: 'SPEC', action: { kind: 'none' } });
});
test('spec decide: stopped editor/lens result records, retries once, then escalates', () => {
  const stopped = (stage: 'editor' | 'lens', patch: Partial<NonNullable<SpecState['unit']>> = {}) => {
    const unit = { id: `ses_orch_4_spec_${stage}_1`, stage, round: 1, exists: true, active: false, final: 'no marker', attempt2: false, ...patch };
    return stage === 'editor'
      ? spec({ reviews: [gptReview], unit })
      : spec({ reviews: [gptReview], editors: [editorMarker], unit });
  };
  const third = { reviewer: 'third' as const, round: 1, text: 'NO_FINDINGS' };
  const editing = stopped('editor', { final: 'table\nOperator questions: none' });
  assert.deepEqual(decide(specFacts('T3', { ...editing, reviews: [gptReview, third] })),
    { stage: 'SPEC', action: { kind: 'spec-record', stage: 'editor', round: 1, text: 'table\nOperator questions: none' } });
  assert.deepEqual(decide(specFacts('T2', stopped('lens', { final: 'ok\nLENS-RESULT ready' }))),
    { stage: 'SPEC', action: { kind: 'spec-record', stage: 'lens', round: 1, text: 'ok\nLENS-RESULT ready', result: 'ready' } });
  assert.deepEqual(decide(specFacts('T2', stopped('lens'))), { stage: 'SPEC', action: { kind: 'spec-prompt', stage: 'lens', round: 1, attempt: 2 } });
  assert.deepEqual(decide(specFacts('T2', stopped('lens', { attempt2: true }))), { stage: 'SPEC', action: { kind: 'spec-escalate', round: 1, reason: 'lens produced no result' } });
  assert.equal(parseSpecEditorMessage('Operator questions: none'), 'Operator questions: none');
  assert.equal(parseSpecEditorMessage('table\nOperator questions:\n- which?'), 'table\nOperator questions:\n- which?');
  assert.equal(parseSpecEditorMessage('table'), undefined);
  assert.equal(parseSpecEditorMessage('Operator questions:'), undefined);
  assert.equal(parseSpecLensMessage('ok\nLENS-RESULT questions')?.result, 'questions');
  assert.equal(parseSpecLensMessage('LENS-RESULT maybe'), undefined);
});

const atMin = (minute: number) => new Date(Date.UTC(2026, 11, 22, 10, minute)).toISOString();
const idleWorker = { id: 'ses_orch_4', active: false, created: 29 * 60_000, idle: 100 };
const findingsReview = (text: string, patch: Partial<Review> = {}): Review =>
  ({ head: 'abc', reviewer: 'gpt', round: 1, result: 'FINDINGS', text, id: 10, created_at: atMin(0), ...patch });
const declinedComment = (id: number, minute: number, lines: string) => parseFindingsComments([{
  body: `orch-findings\nround: 1\n${lines}`, id, created_at: atMin(minute), author_association: 'OWNER',
}]);

test('finding list parses id fields, headings, bold ids, ordinals, trailing severity and unreadable severity', () => {
  assert.deepEqual(reviewFindings({ reviewer: 'gpt', result: 'FINDINGS', text: `- **id:** F1\n- **type:** spec\n- **severity:** P1\n### F2\n- **severity:** P2 (does not block the merge)\n**F3**\n- **severity:** P0 trailing text\n- **severity:** P1` }), [
    { reviewer: 'gpt', id: 'F1', severity: 'P1' },
    { reviewer: 'gpt', id: 'F2', severity: 'P2' },
    { reviewer: 'gpt', id: 'F3', severity: 'P0' },
    { reviewer: 'gpt', id: '#4', severity: 'P1' },
  ]);
  assert.deepEqual(reviewFindings({ reviewer: 'opus', result: 'FINDINGS', text: 'no severity field' }), [{ reviewer: 'opus', id: '#1', severity: 'P?' }]);
  assert.deepEqual(reviewFindings({ reviewer: 'gpt', result: 'NO_FINDINGS', text: '### F1\n- **severity:** P1' }), []);
  assert.deepEqual(reviewFindings({ reviewer: 'gpt', result: 'FINDINGS', text: '- `id:` F9\n- `**severity:**` P1' }), [{ reviewer: 'gpt', id: 'F9', severity: 'P1' }]);
  const cleanFacts = facts({ ...reviewed, smokeNotApplicable: true });
  assert.deepEqual(decide(cleanFacts), { stage: 'READY', action: { kind: 'merge' } });
});

test('declined P1 holds the merge and wakes once while smoke still runs; acceptance repairs status then READY', () => {
  const review = findingsReview('### F1\n- **severity:** P1');
  const f = facts({
    reviews: [review], worker: idleWorker, statuses: { 'orch-review/gpt': 'failure' },
    findingsComments: declinedComment(11, 1, 'gpt F1 P1: declined: not needed'),
  });
  f.seen = [workerPromptID(f, 'review_1', 'abc')];
  const d = decide(f);
  assert.equal(d.stage, 'SMOKE');
  assert.equal(d.action.kind, 'prompt');
  if (d.action.kind === 'prompt') assert.equal(d.action.id, 'msg_orch_4_smoke_abc');
  assert.equal(d.wake?.basis, '11');
  assert.match(d.wake!.text, /PR #5/);
  assert.match(d.wake!.text, /gpt F1 P1 declined: not needed/);
  assert.match(d.wake!.text, /declines: accepted/);
  const marked = { ...f, smokeNotApplicable: true, architectWakes: ['11'] };
  const held = decide(marked);
  assert.deepEqual(held, { stage: 'HELD', action: { kind: 'none' } });
  assert.equal(trainCandidate(marked), false);
  const accepted = { ...marked, decisions: [{ id: 12, created_at: atMin(2), body: 'orch-architect-decision\ndeclines: accepted' }] };
  const repairable = decide(accepted);
  assert.equal(repairable.stage, 'REVIEW');
  assert.deepEqual(repairable.action, { kind: 'review', round: 1, reviewers: [] });
  assert.deepEqual(reviewStatus(accepted, review), { state: 'success', description: 'Architect decision comment 12' });
  assert.deepEqual(decide({ ...accepted, statuses: { 'orch-review/gpt': 'success' } }), { stage: 'READY', action: { kind: 'merge' } });
});

test('partial push keeps the same wake and hold on a new head without delaying CI or smoke', () => {
  const review = findingsReview('### F1\n- **severity:** P1\n### F2\n- **severity:** P1');
  const f = facts({
    reviews: [review], worker: idleWorker, ci: 'pending',
    pr: { ...facts().pr!, head: 'new' },
    findingsComments: declinedComment(11, 1, 'gpt F1 P1: fixed\ngpt F2 P1: declined: keep'),
  });
  const ci = decide(f);
  assert.deepEqual(ci, { stage: 'CI', action: { kind: 'none' }, ...(ci.wake ? { wake: ci.wake } : {}) });
  assert.equal(ci.wake?.basis, '11');
  assert.match(ci.wake!.text, /gpt F2 P1 declined: keep/);
  assert.doesNotMatch(ci.wake!.text, /gpt F1/);
  f.ci = 'success';
  const smoke = decide(f);
  assert.equal(smoke.stage, 'SMOKE');
  assert.equal(smoke.action.kind, 'prompt');
  if (smoke.action.kind === 'prompt') assert.equal(smoke.action.id, 'msg_orch_4_smoke_new');
  assert.deepEqual(smoke.wake, ci.wake);
  f.smokeNotApplicable = true;
  const held = decide(f);
  assert.deepEqual(held, { stage: 'HELD', action: { kind: 'none' }, wake: ci.wake });
});

test('declines fix sends the decision to an idle worker, clears only after newer lines, and keeps accepted findings settled', () => {
  const review = findingsReview('### F1\n- **severity:** P1\n### F2\n- **severity:** P1');
  const comment = declinedComment(11, 1, 'gpt F1 P1: declined: a\ngpt F2 P1: declined: b');
  const decision = { id: 20, created_at: atMin(2), body: 'orch-architect-decision\ndeclines: fix gpt F1' };
  const f = facts({ reviews: [review], worker: idleWorker, smokeNotApplicable: true, findingsComments: comment, decisions: [decision], statuses: { 'orch-review/gpt': 'failure' } });
  const d = decide(f);
  assert.equal(d.stage, 'FIXING');
  assert.equal(d.action.kind, 'prompt');
  if (d.action.kind === 'prompt') {
    assert.equal(d.action.id, declinePromptID(f, decision));
    assert.match(d.action.text, /declines: fix gpt F1/);
    assert.match(d.action.text, /Ordered findings: gpt F1 P1\n/);
  }
  assert.equal(d.wake, undefined);
  const waiting = { ...f, seen: [d.action!.kind === 'prompt' ? d.action!.id : ''] };
  const stopped = decide(waiting);
  assert.equal(stopped.stage, 'FIXING');
  assert.equal(stopped.action.kind, 'notify');
  if (stopped.action.kind === 'notify') assert.match(stopped.action.text, /stopped 100/);
  // Declining the accepted finding again neither wakes nor holds, and F1 stays ordered.
  const again = { ...waiting, findingsComments: [...comment, ...declinedComment(21, 3, 'gpt F2 P1: declined: again')] };
  const stillOrdered = decide(again);
  assert.equal(stillOrdered.stage, 'FIXING');
  assert.equal(stillOrdered.wake, undefined);
  // A new blocking decline on the still-ordered finding starts a new wake keyed by its comment.
  const renewed = { ...waiting, findingsComments: [...comment, ...declinedComment(22, 4, 'gpt F1 P1: declined: refused')] };
  const renewedDecision = decide(renewed);
  assert.equal(renewedDecision.stage, 'HELD');
  assert.equal(renewedDecision.wake?.basis, '22');
  assert.match(renewedDecision.wake!.text, /gpt F1 P1 declined: refused/);
  const updated = {
    ...waiting,
    pr: { ...facts().pr!, head: 'new' },
    findingsComments: [...comment, ...declinedComment(21, 3, 'gpt F1 P1: fixed\ngpt F2 P1: declined: again')],
    statuses: { 'orch-review/gpt': 'failure' },
  };
  const cleared = decide(updated);
  assert.deepEqual(cleared, { stage: 'READY', action: { kind: 'merge' } });
  assert.equal(reviewStatus(updated, review).description, 'Architect decision comment 20');
});

test('missing dispositions prompt once per reviewed head, then every missing finding including P2 is blocking', () => {
  const review = findingsReview('### F1\n- **severity:** P2');
  const f = facts({ reviews: [review], worker: idleWorker, smokeNotApplicable: true, statuses: { 'orch-review/gpt': 'failure' } });
  const findingsID = workerPromptID(f, 'review_1', 'abc');
  const missingID = reviewMissingPromptID(f, 1, 'abc');
  f.seen = [findingsID];
  const missing = decide(f);
  assert.equal(missing.stage, 'FIXING');
  assert.equal(missing.action.kind, 'prompt');
  if (missing.action.kind === 'prompt') assert.equal(missing.action.id, missingID);
  assert.equal(missing.wake, undefined);
  // A push before the missing-lines prompt keeps that prompt keyed to the reviewed head.
  const pushedBeforePrompt = { ...f, pr: { ...facts().pr!, head: 'new' } };
  const missingAfterPush = decide(pushedBeforePrompt);
  assert.equal(missingAfterPush.stage, 'FIXING');
  assert.equal(missingAfterPush.action.kind, 'prompt');
  if (missingAfterPush.action.kind === 'prompt') assert.equal(missingAfterPush.action.id, missingID);
  f.seen.push(missingID);
  const held = decide(f);
  assert.equal(held.stage, 'HELD');
  assert.equal(held.action.kind, 'none');
  assert.equal(held.wake?.basis, '10');
  assert.match(held.wake!.text, /gpt F1 P2 no disposition/);
  // A push does not settle a remaining missing disposition: the same hold applies on the new head.
  const heldAfterPush = decide({ ...pushedBeforePrompt, seen: [findingsID, missingID] });
  assert.deepEqual(heldAfterPush, held);
  // Acceptance newer than the review comment releases the hold and names its status.
  const accepted = { ...f, decisions: [{ id: 30, created_at: atMin(2), body: 'orch-architect-decision\ndeclines: accepted' }] };
  const d = decide(accepted);
  assert.equal(d.stage, 'REVIEW');
  assert.deepEqual(d.action, { kind: 'review', round: 1, reviewers: [] });
  assert.deepEqual(reviewStatus(accepted, review), { state: 'success', description: 'Architect decision comment 30' });
});

test('a partial push keeps an omitted finding unresolved through one missing prompt and merge hold', () => {
  const review = findingsReview('### F1\n- **severity:** P1\n### F2\n- **severity:** P1');
  const f = facts({
    reviews: [review], worker: idleWorker, smokeNotApplicable: true, statuses: { 'orch-review/gpt': 'failure' },
    findingsComments: declinedComment(11, 1, 'gpt F1 P1: fixed'),
    pr: { ...facts().pr!, head: 'new' },
  });
  f.seen = [workerPromptID(f, 'review_1', 'abc')];
  const prompt = decide(f);
  assert.equal(prompt.stage, 'FIXING');
  assert.equal(prompt.action.kind, 'prompt');
  if (prompt.action.kind === 'prompt') assert.equal(prompt.action.id, reviewMissingPromptID(f, 1, 'abc'));
  assert.equal(prompt.wake, undefined);
  f.seen.push(prompt.action.kind === 'prompt' ? prompt.action.id : '');
  const held = decide(f);
  assert.equal(held.stage, 'HELD');
  assert.equal(held.wake?.basis, '11');
  assert.match(held.wake!.text, /gpt F2 P1 no disposition/);
  assert.doesNotMatch(held.wake!.text, /gpt F1/);
});

test('fixed without a new head, unreadable declines and review severity override worker wording', () => {
  const fixedReview = findingsReview('### F1\n- **severity:** P2');
  const fixed = facts({ reviews: [fixedReview], worker: idleWorker, smokeNotApplicable: true, statuses: { 'orch-review/gpt': 'failure' },
    findingsComments: declinedComment(11, 1, 'gpt F1 P2: fixed') });
  const fixedDecision = decide(fixed);
  assert.equal(fixedDecision.stage, 'HELD');
  assert.match(fixedDecision.wake!.text, /gpt F1 P2 no new head/);
  const unreadable = findingsReview('no severity field');
  const unreadableFacts = facts({ reviews: [unreadable], worker: idleWorker, smokeNotApplicable: true, statuses: { 'orch-review/gpt': 'failure' },
    findingsComments: declinedComment(11, 1, 'gpt #1 P?: declined: real') });
  const unreadableDecision = decide(unreadableFacts);
  assert.equal(unreadableDecision.stage, 'HELD');
  assert.match(unreadableDecision.wake!.text, /gpt #1 P\? declined: real \(unreadable severity\)/);
  const p1Review = findingsReview('### F1\n- **severity:** P1');
  const wrongCopy = facts({ reviews: [p1Review], worker: idleWorker, smokeNotApplicable: true, statuses: { 'orch-review/gpt': 'failure' },
    findingsComments: declinedComment(11, 1, 'gpt F1 P2: declined: copied severity wrong') });
  const wrongDecision = decide(wrongCopy);
  assert.equal(wrongDecision.stage, 'HELD');
  assert.match(wrongDecision.wake!.text, /gpt F1 P1 declined:/);
});

test('older, unauthorized or declines-less decisions do not release the hold', () => {
  const review = findingsReview('### F1\n- **severity:** P1');
  const comment = declinedComment(11, 1, 'gpt F1 P1: declined: no');
  const base = facts({ reviews: [review], worker: idleWorker, smokeNotApplicable: true, statuses: { 'orch-review/gpt': 'failure' }, findingsComments: comment });
  for (const decision of [
    { id: 20, created_at: atMin(0), body: 'orch-architect-decision\ndeclines: accepted' },
    { id: 21, created_at: atMin(2), body: 'orch-architect-decision\nnot about declines' },
  ]) {
    const d = decide({ ...base, decisions: [decision] });
    assert.equal(d.stage, 'HELD'); assert.ok(d.wake);
  }
  assert.deepEqual(parseDecisions([{ body: 'orch-architect-decision\ndeclines: accepted', author_association: 'CONTRIBUTOR', id: 1 }]), []);
  assert.deepEqual(parseDecisions([{ body: 'orch-architect-decision\ndeclines: accepted', author_association: 'OWNER', id: 2, created_at: atMin(2) }]),
    [{ id: 2, created_at: atMin(2), body: 'orch-architect-decision\ndeclines: accepted' }]);
});

test('only P2 declines never wake or hold; P1 plus P2 wakes only for P1', () => {
  const p2 = findingsReview('### F1\n- **severity:** P2');
  const f = facts({ reviews: [p2], worker: idleWorker, smokeNotApplicable: true, statuses: { 'orch-review/gpt': 'failure' },
    findingsComments: declinedComment(11, 1, 'gpt F1 P2: declined: test scope') });
  const d = decide(f);
  assert.equal(d.stage, 'REVIEW');
  assert.deepEqual(d.action, { kind: 'review', round: 1, reviewers: [] });
  assert.equal(d.wake, undefined);
  assert.deepEqual(reviewStatus(f, p2), { state: 'success', description: 'only P2 declined' });
  const pushed = { ...f, statuses: {}, pr: { ...facts().pr!, head: 'new' } };
  assert.deepEqual(decide(pushed), { stage: 'READY', action: { kind: 'merge' } });
  const both = findingsReview('### F1\n- **severity:** P1\n### F2\n- **severity:** P2');
  const mixed = facts({ reviews: [both], worker: idleWorker, smokeNotApplicable: true, statuses: { 'orch-review/gpt': 'failure' },
    findingsComments: declinedComment(11, 1, 'gpt F1 P1: declined: real\ngpt F2 P2: declined: minor') });
  const mixedDecision = decide(mixed);
  assert.equal(mixedDecision.stage, 'HELD');
  assert.match(mixedDecision.wake!.text, /gpt F1 P1/);
  assert.doesNotMatch(mixedDecision.wake!.text, /gpt F2 P2/);
});

test('T3 findings with the same id stay distinct by reviewer', () => {
  const gpt = findingsReview('### F1\n- **severity:** P1', { reviewer: 'gpt' });
  const opus = findingsReview('### F1\n- **severity:** P1', { reviewer: 'opus' });
  const f = facts({ tier: 'T3', reviews: [gpt, opus], worker: idleWorker, smokeNotApplicable: true, statuses: { 'orch-review/gpt': 'failure', 'orch-review/opus': 'failure' },
    findingsComments: declinedComment(11, 1, 'gpt F1 P1: declined: gpt reason\nopus F1 P1: declined: opus reason') });
  const d = decide(f);
  assert.equal(d.stage, 'HELD');
  assert.match(d.wake!.text, /gpt F1 P1 declined: gpt reason/);
  assert.match(d.wake!.text, /opus F1 P1 declined: opus reason/);
  const accepted = { ...f, decisions: [{ id: 20, created_at: atMin(2), body: 'orch-architect-decision\ndeclines: fix gpt F1' }] };
  const repair = decide(accepted);
  assert.equal(repair.stage, 'REVIEW');
  const ordered = decide({ ...accepted, statuses: { 'orch-review/gpt': 'failure', 'orch-review/opus': 'success' } });
  assert.equal(ordered.stage, 'FIXING');
  assert.equal(ordered.action.kind, 'prompt');
});

test('a declined finding accepted by a fix list stays settled when declined again', () => {
  const review = findingsReview('### F1\n- **severity:** P1\n### F2\n- **severity:** P1');
  const comments = [
    ...declinedComment(11, 1, 'gpt F1 P1: declined: a\ngpt F2 P1: declined: b'),
    ...declinedComment(21, 3, 'gpt F1 P1: fixed\ngpt F2 P1: declined: again'),
  ];
  const f = facts({ reviews: [review], worker: idleWorker, smokeNotApplicable: true, pr: { ...facts().pr!, head: 'new' }, statuses: { 'orch-review/gpt': 'failure' },
    findingsComments: comments, decisions: [{ id: 20, created_at: atMin(2), body: 'orch-architect-decision\ndeclines: fix gpt F1' }] });
  const d = decide(f);
  assert.deepEqual(d, { stage: 'READY', action: { kind: 'merge' } });
});


test('a fix list naming no finding of the round reads as plain fix; a valid nonblocking name accepts other declines', () => {
  const review = findingsReview('### F1\n- **severity:** P1\n### F2\n- **severity:** P1\n### F3\n- **severity:** P2');
  const comment = declinedComment(11, 1, 'gpt F1 P1: declined: a\ngpt F2 P1: declined: b\ngpt F3 P2: declined: c');
  const base = facts({ reviews: [review], worker: idleWorker, smokeNotApplicable: true, findingsComments: comment, statuses: { 'orch-review/gpt': 'failure' } });
  const invalid = { ...base, decisions: [{ id: 20, created_at: atMin(2), body: 'orch-architect-decision\ndeclines: fix gpt NOPE' }] };
  const invalidPrompt = decide(invalid);
  assert.equal(invalidPrompt.stage, 'FIXING');
  assert.equal(invalidPrompt.action.kind, 'prompt');
  if (invalidPrompt.action.kind === 'prompt') assert.match(invalidPrompt.action.text, /Ordered findings: gpt F1 P1, gpt F2 P1\n/);
  // Naming the P2 finding is valid, so the other blocking declines were accepted.
  const nonblocking = { ...base, decisions: [{ id: 21, created_at: atMin(2), body: 'orch-architect-decision\ndeclines: fix gpt F3' }] };
  const accepted = decide({ ...nonblocking, findingsComments: [...comment, ...declinedComment(22, 3, 'gpt F1 P1: declined: still bad')] });
  assert.equal(accepted.stage, 'REVIEW');
  assert.deepEqual(accepted.action, { kind: 'review', round: 1, reviewers: [] });
  assert.equal(accepted.wake, undefined);
  assert.deepEqual(reviewStatus({ ...nonblocking, findingsComments: [...comment, ...declinedComment(22, 3, 'gpt F1 P1: declined: still bad')] }, review),
    { state: 'success', description: 'Architect decision comment 21' });
});


test('an accepted decision settles a fixed finding held for no new head, and fix orders it', () => {
  const review = findingsReview('### F1\n- **severity:** P2');
  const fixedComment = declinedComment(11, 1, 'gpt F1 P2: fixed');
  const base = facts({ reviews: [review], worker: idleWorker, smokeNotApplicable: true, statuses: { 'orch-review/gpt': 'failure' },
    findingsComments: fixedComment });
  const fixed = decide(base);
  assert.equal(fixed.stage, 'HELD');
  assert.equal(fixed.wake?.basis, '11');
  const accepted = { ...base, decisions: [{ id: 20, created_at: atMin(2), body: 'orch-architect-decision\ndeclines: accepted' }] };
  assert.equal(decide(accepted).stage, 'REVIEW');
  assert.deepEqual(reviewStatus(accepted, review), { state: 'success', description: 'Architect decision comment 20' });
  assert.deepEqual(decide({ ...accepted, statuses: { 'orch-review/gpt': 'success' } }), { stage: 'READY', action: { kind: 'merge' } });
  const ordered = { ...base, decisions: [{ id: 21, created_at: atMin(2), body: 'orch-architect-decision\ndeclines: fix' }] };
  const prompt = decide(ordered);
  assert.equal(prompt.stage, 'FIXING');
  assert.equal(prompt.action.kind, 'prompt');
  if (prompt.action.kind === 'prompt') {
    assert.equal(prompt.action.id, declinePromptID(ordered, ordered.decisions![0]));
    assert.match(prompt.action.text, /Ordered findings: gpt F1 P2/);
  }
  const waiting = { ...ordered, seen: [prompt.action.kind === 'prompt' ? prompt.action.id : ''] };
  const stopped = decide(waiting);
  assert.equal(stopped.stage, 'FIXING');
  assert.equal(stopped.action.kind, 'notify');
  const pushed = {
    ...waiting,
    pr: { ...facts().pr!, head: 'new' },
    findingsComments: [...fixedComment, ...declinedComment(22, 3, 'gpt F1 P2: fixed')],
    statuses: {},
  };
  assert.deepEqual(decide(pushed), { stage: 'READY', action: { kind: 'merge' } });
});


test('a push keeps an outstanding fix order until a newer disposition line arrives', () => {
  const review = findingsReview('### F1\n- **severity:** P2');
  const fixedComment = declinedComment(11, 1, 'gpt F1 P2: fixed');
  const decision = { id: 20, created_at: atMin(2), body: 'orch-architect-decision\ndeclines: fix' };
  const f = facts({
    reviews: [review], worker: idleWorker, smokeNotApplicable: true, statuses: { 'orch-review/gpt': 'failure' },
    findingsComments: fixedComment, decisions: [decision],
  });
  const ordered = decide(f);
  assert.equal(ordered.stage, 'FIXING');
  assert.equal(ordered.action.kind, 'prompt');
  const promptID = ordered.action.kind === 'prompt' ? ordered.action.id : '';
  if (ordered.action.kind === 'prompt') assert.equal(ordered.action.id, declinePromptID(f, decision));
  // A push without a newer disposition line keeps the order and keeps asking for the worker's lines.
  const pushed = {
    ...f, seen: [], worker: { ...idleWorker, active: true }, statuses: {},
    pr: { ...facts().pr!, head: 'new' },
  };
  const pushedPrompt = decide(pushed);
  assert.equal(pushedPrompt.stage, 'FIXING');
  assert.equal(pushedPrompt.action.kind, 'prompt');
  if (pushedPrompt.action.kind === 'prompt') assert.equal(pushedPrompt.action.id, promptID);
  const waiting = { ...pushed, seen: [promptID], worker: idleWorker };
  const stopped = decide(waiting);
  assert.equal(stopped.stage, 'FIXING');
  assert.equal(stopped.action.kind, 'notify');
  if (stopped.action.kind === 'notify') assert.match(stopped.action.text, /stopped 100/);
  // Only a newer orch-findings line for the finding clears the order.
  const cleared = {
    ...waiting,
    findingsComments: [...fixedComment, ...declinedComment(21, 3, 'gpt F1 P2: fixed')],
  };
  assert.deepEqual(decide(cleared), { stage: 'READY', action: { kind: 'merge' } });
});

const min = 60_000;
// An active worker created at 0 whose step started at `start` and whose HEAD is from `commit`.
const clocked = (now: number, start: number, commit = 0, patch: Partial<Facts> = {}) => facts({ now: now * min, commitTime: commit * min,
  worker: { id: 'ses_orch_4', active: true, created: 0 }, step: { prompt: { id: `msg_orch_4_start_${start}`, at: start * min }, others: 0 }, ...patch });
const progressNotice = (f: Facts) => noticeCandidates(f).find(n => n.kind === 'no-progress');

test('three completed compactions after the last commit send no-progress early once per head and step start; two stay quiet', () => {
  const f = clocked(5, 0, 0, { compactions: 3 });
  const early = progressNotice(f);
  assert.ok(early);
  assert.equal(early.id, `msg_orch_4_no-progress_abc_0_0`);
  assert.match(early.text, /3 completed compactions since last commit/);
  assert.equal(progressNotice(clocked(5, 0, 0, { compactions: 2 })), undefined);
  assert.equal(progressNotice(clocked(5, 0, 0, { compactions: undefined })), undefined);
  assert.equal(progressNotice(clocked(5, 0, 0, { compactions: 4 }))!.id, early.id);
  // A new step or head changes the key, while the 40-minute notice keeps its own key.
  assert.notEqual(progressNotice(clocked(5, 1, 0, { compactions: 3 }))!.id, early.id);
  const old = clocked(5, 0, 5, { compactions: 0 });
  assert.notEqual(progressNotice(clocked(45, 0, 5, { compactions: 3 }))!.id, progressNotice(clocked(5, 0, 0, { compactions: 3 }))!.id);
  assert.equal(progressNotice(old), undefined);
});

test('no-progress starts at 40 minutes; the early compaction notice covers every clock below it', () => {
  for (const now of [20, 39]) {
    assert.equal(progressNotice(clocked(now, 0, 0, { compactions: 0 })), undefined);
    assert.equal(progressNotice(clocked(now, 0, 0, { compactions: 3 }))!.id, 'msg_orch_4_no-progress_abc_0_0');
  }
  for (const [now, periods, due] of [[40, 2, ''], [60, 3, '; an architect wake is due']] as const) {
    for (const compactions of [0, 3]) {
      const n = progressNotice(clocked(now, 0, 0, { compactions }))!;
      assert.equal(n.id, `msg_orch_4_no-progress_abc_0_${periods}`);
      assert.equal(n.text, `ses_orch_4 active; HEAD abc; ${now} minutes without a new head; an order is due${due}`);
    }
  }
});

test('progress line names the compaction count or unknown', () => {
  const base = { stage: 'FIXING' as const, cli: 'runner' };
  assert.match(progressWakeText(clocked(60, 0, 0, { compactions: 3 }), base), /compactions since last commit 3/);
  assert.match(progressWakeText(clocked(60, 0, 0, { compactions: 0 }), base), /compactions since last commit 0/);
  assert.match(progressWakeText(clocked(60, 0, 0), base), /compactions since last commit unknown/);
});

test('#1237: an old commit and a fresh runner prompt give no notice and no wake; each new prompt restarts both', () => {
  const fresh = clocked(305, 300);
  assert.equal(progressNotice(fresh), undefined);
  assert.equal(progressWake(fresh, []), undefined);
  const first = progressNotice(clocked(340, 300))!;
  const again = progressNotice(clocked(440, 400))!;
  assert.notEqual(first.id, again.id);
  const sent: ProgressWake[] = [progressWake(clocked(360, 300), [])!];
  assert.deepEqual(sent[0], { head: 'abc', step: 'msg_orch_4_start_300', headClock: 60 });
  assert.equal(progressWake(clocked(365, 300), sent), undefined);
  assert.equal(progressWake(clocked(460, 400), sent)?.headClock, 60);
});

test('#1247: head wakes at 60 and 120 minutes, notices say what is due, and only the highest passed threshold is sent', () => {
  assert.equal(progressNotice(clocked(39, 0)), undefined);
  assert.match(progressNotice(clocked(40, 0))!.text, /40 minutes without a new head; an order is due$/);
  assert.match(progressNotice(clocked(60, 0))!.text, /an order is due; an architect wake is due$/);
  assert.equal(progressWake(clocked(59, 0), []), undefined);
  const sixty = progressWake(clocked(60, 0), [])!;
  assert.equal(sixty.headClock, 60);
  assert.equal(progressWake(clocked(115, 0), [sixty]), undefined);
  assert.deepEqual(progressWake(clocked(120, 0), [sixty]), { head: 'abc', step: 'msg_orch_4_start_0', headClock: 120, stepClock: 120 });
  // Passed unsent: one wake with the highest threshold of each clock.
  const late = progressWake(clocked(250, 0), [])!;
  assert.deepEqual([late.headClock, late.stepClock], [120, 240]);
  assert.equal(progressWake(clocked(300, 0), [late]), undefined);
});

test('a new head resets only the head clock; a worker committing every 30 minutes gets step wakes', () => {
  const sent: ProgressWake[] = [];
  const seen: string[] = [];
  for (let now = 0; now <= 300; now += 5) {
    const wake = progressWake(clocked(now, 0, now - now % 30, { localHead: `head${Math.floor(now / 30)}` }), sent);
    if (wake) { sent.push(wake); seen.push(`${now}:${wake.headClock ?? '-'}/${wake.stepClock ?? '-'}`); }
  }
  assert.deepEqual(seen, ['120:-/120', '240:-/240']);
});

test('no wake for a pending question, an idle worker, an escalated or merged Issue', () => {
  assert.ok(progressWake(clocked(120, 0), []));
  assert.equal(progressWake(clocked(120, 0, 0, { requests: [{ id: 'q', session: 'ses_orch_4', text: 'q' }] }), []), undefined);
  assert.equal(progressWake(clocked(120, 0, 0, { worker: { id: 'ses_orch_4', active: false, created: 0 } }), []), undefined);
  assert.equal(progressWake(clocked(120, 0, 0, { escalated: true }), []), undefined);
  assert.equal(progressWake(clocked(120, 0, 0, { pr: { number: 5, head: 'abc', draft: false, merged: true, behind: false, conflict: false } }), []), undefined);
});

test('step start is the newest runner prompt, never a say; unknown falls back to worker creation', () => {
  const at = (id: string, minute?: number) => ({ id, ...(minute === undefined ? {} : { at: minute * min }) });
  assert.deepEqual(stepOf('orch', 4, [at('msg_orch_4_start_1', 1), at('msg_orch_4_ci_abc', 2), at('msg_orch_4_say_9', 40), at('msg_other', 41)]),
    { prompt: { id: 'msg_orch_4_ci_abc', at: 2 * min }, others: 2, newest: 41 * min });
  const unknown = stepOf('orch', 4, [at('msg_orch_4_start_1'), at('msg_orch_4_say_9', 40)]);
  assert.deepEqual(unknown, { others: 1, newest: 40 * min });
  const f = clocked(60, 0, 0, { step: unknown });
  assert.equal(progressWake(f, [])?.step, 'ses_orch_4');
});

test('the marker round-trips, holds only IDs and numbers, and only authorized markers count', () => {
  const wake = { head: 'abc', step: 'msg_orch_4_start_1', headClock: 60, stepClock: 120 };
  assert.equal(progressMarker(wake), 'orch-progress-wake\nhead: abc\nstep: msg_orch_4_start_1\nhead-clock: 60\nstep-clock: 120');
  assert.deepEqual(parseProgressWakes([{ body: progressMarker(wake), author_association: 'OWNER' }]), [wake]);
  assert.deepEqual(parseProgressWakes([{ body: progressMarker(wake), author_association: 'NONE' }]), []);
});

test('predecessors are read from any place in the body, once per "depends on #"', () => {
  assert.deepEqual(predecessorNumbers('- depends on #3\r\nThis Depends On #4, and DEPENDS ON #5 and depends on #6.\ndepends on #3'), [3, 4, 5, 6]);
  assert.deepEqual(predecessorNumbers('depends on #1 and #2'), [1]);
  for (const body of ['needs #1', 'depends on #M', '', null]) assert.deepEqual(predecessorNumbers(body), []);
});
test('a new worktree is based on main, on the one ready predecessor, or refused', () => {
  const ready = { number: 1, abandoned: false, ready: true };
  assert.equal(admissionBase([]), 'origin/main');
  assert.equal(admissionBase([ready]), 'origin/orch/1');
  for (const refused of [[{ ...ready, ready: false }], [ready, { ...ready, number: 2 }], [{ ...ready, abandoned: true }]]) assert.equal(admissionBase(refused), undefined);
});
test('an open predecessor holds a green PR and withholds the base prompt; red CI is fixed as usual', () => {
  const unlanded = [{ number: 1, abandoned: false, ready: true }];
  const behind = { number: 5, head: 'abc', draft: false, merged: false, behind: true, conflict: true };
  for (const patch of [{}, reviewed, { ...reviewed, smokeNotApplicable: true }]) {
    const f = facts({ ...patch, unlanded });
    assert.deepEqual(decide(f), { stage: 'HELD', action: { kind: 'none' } });
    assert.deepEqual(decide({ ...f, pr: behind }), { stage: 'HELD', action: { kind: 'none' } });
    assert.equal(trainCandidate(f), false);
  }
  assert.equal(trainCandidate(facts({ ...reviewed, smokeNotApplicable: true })), true);
  assert.deepEqual(decide(facts({ unlanded, ci: 'pending', pr: behind })), { stage: 'CI', action: { kind: 'none' } });
  const red = decide(facts({ unlanded, ci: 'failure', pr: behind }));
  assert.equal(red.action.kind === 'prompt' && red.action.id, 'msg_orch_4_ci_abc');
  assert.equal(decide(facts({ unlanded, pr: { ...behind, draft: true } })).stage, 'WORKING');
});
test('an abandoned predecessor escalates a green PR and is named', () => {
  const unlanded = [{ number: 2, abandoned: false, ready: true }, { number: 1, abandoned: true, ready: false }];
  const d = decide(facts({ unlanded }));
  assert.equal(d.stage, 'ESCALATED');
  assert.equal(d.action.kind, 'escalate');
  assert.match(d.action.kind === 'escalate' ? d.action.reason : '', /Predecessor #1 was abandoned.*removes "depends on #1"/);
  // A conflicting PR gets no CI run, so waiting for green would stall it unseen.
  const pr = { number: 5, head: 'abc', draft: false, merged: false, behind: false, conflict: true };
  assert.deepEqual(decide(facts({ unlanded, ci: 'pending', pr })), d);
  assert.equal(decide(facts({ unlanded, ci: 'pending' })).stage, 'CI');
  const red = decide(facts({ unlanded, ci: 'failure', pr }));
  assert.equal(red.action.kind === 'prompt' && red.action.id, 'msg_orch_4_ci_abc');
});

test('a usage-limited worker holds runner prompts, then is resumed only where it owes work', () => {
  const reset = { at: 60 * 60_000, entry: 'lim1' };
  const worker = { id: 'ses_orch_4', active: false, created: 0, idle: 1, failure: { reason: 'rate_limit', limit: true, reset } };
  const red = facts({ worker, ci: 'failure', workerFallback: 'openai/gpt' });
  const stopped = decide(red).action;
  assert.equal(stopped.kind, 'notify');
  assert.match((stopped as any).text, /usage limit: relaunch with start 4 --model openai\/gpt --reason "<text>"; limit resets 1970-01-01T01:00:00\.000Z/);
  // Once the notice is seen nothing goes out: the CI prompt stays held.
  assert.deepEqual(decide({ ...red, seen: [(stopped as any).id] }).action, { kind: 'none' });
  const after = { ...red, now: reset.at };
  const resume = decide(after);
  assert.equal(resume.stage, 'FIXING');
  assert.equal((resume.action as any).id, 'msg_orch_4_resume_lim1');
  // The resume starts the worker's step, so the wait counts for no clock.
  assert.ok(isRunnerPrompt('orch', 4, 'msg_orch_4_resume_lim1'));
  for (const [stage, patch] of [['CI', { ci: 'pending' }], ['REVIEW', { ci: 'success' }], ['READY', { ci: 'success', ...reviewed, smokeNotApplicable: true }], ['HELD', { ci: 'success', ...reviewed, unlanded: [{ number: 3, abandoned: false, ready: true }] }]] as const) {
    const d = decide({ ...after, ...patch });
    assert.equal(d.stage, stage);
    assert.notEqual(d.action.kind, 'prompt', stage);
  }
  assert.deepEqual(decide({ ...after, pr: { ...after.pr!, merged: true } }).action, { kind: 'finish' });
  assert.deepEqual(decide({ ...after, escalated: true }).action, { kind: 'finish' });
});

test('a worker idle for 15 minutes with no runner action gets one more stopped notice', () => {
  const at = (minutes: number) => 100 + minutes * 60_000;
  const f = facts({ pr: undefined, now: at(14), worker: { id: 'ses_orch_4', active: false, created: 0, idle: 100 } });
  const first = decide(f).action;
  assert.equal(first.kind, 'notify');
  if (first.kind === 'notify') f.seen.push(first.id);
  assert.equal(decide(f).action.kind, 'none');
  f.now = at(15);
  const late = decide(f).action;
  assert.ok(late.kind === 'notify');
  assert.equal(late.id, messageID('orch', 4, 'stopped', '100_15'));
  assert.match(late.text, /idle 15 minutes/);
  f.seen.push(late.id); f.now = at(60);
  assert.equal(decide(f).action.kind, 'none');
  // A noticed question does not suppress it; an unnoticed one goes first.
  const asked = facts({ pr: undefined, now: at(20), worker: f.worker, seen: [messageID('orch', 4, 'asks', 'form_1')],
    requests: [{ id: 'form_1', session: 'ses_orch_4', text: 'question' }] });
  const waiting = decide(asked).action;
  assert.ok(waiting.kind === 'notify' && waiting.id === late.id);
  asked.seen.push(late.id);
  assert.equal(decide(asked).action.kind, 'none');
  // A worker that waits for a usage-limit reset gets none.
  const limited = facts({ pr: undefined, now: at(20), seen: [messageID('orch', 4, 'stopped', 100)],
    worker: { ...f.worker!, failure: { reason: 'usage limit', limit: true, reset: { at: at(90), entry: 'e' } } } });
  assert.equal(decide(limited).action.kind, 'none');
});

test('an idle worker whose branch lacks a landed predecessor is prompted once per attempt, unless it asks', () => {
  const idle = { id: 'ses_orch_4', active: false, created: 0, idle: 100 };
  for (const pr of [undefined, { ...facts().pr!, draft: true }]) {
    const f = facts({ now: 5 * 60_000, pr, worker: idle, lacks: [1, 2] });
    const d = decide(f);
    assert.ok(d.action.kind === 'prompt');
    assert.equal(d.stage, 'WORKING');
    assert.equal(d.action.id, messageID('orch', 4, 'landed', '1-2'));
    assert.match(d.action.text, /#1, #2 landed on main; .*merge origin\/main and go on/);
    assert.notEqual((decide({ ...f, seen: [d.action.id] }).action as { id?: string }).id, d.action.id);
    assert.equal(decide({ ...f, requests: [{ id: 'form_1', session: 'ses_orch_4', text: 'q' }] }).action.kind, 'notify');
    const relaunched = decide({ ...f, seen: [d.action.id], worker: { ...idle, id: 'ses_orch_4_2' } }).action;
    assert.ok(relaunched.kind === 'prompt' && relaunched.id === messageID('orch', 4, 'landed', '1-2_2'));
    assert.equal(decide({ ...f, worker: { ...idle, active: true } }).action.kind, 'none');
  }
  // A non-draft PR takes no such prompt.
  assert.doesNotMatch(JSON.stringify(decide(facts({ worker: idle, lacks: [1], ...reviewed }))), /_landed_/);
});

test('only a top-level hold fence holds an Issue', () => {
  assert.equal(holdReason('```hold\r\nreason: wait\r\n```\r\n'), 'wait');
  assert.equal(holdReason('```hold\nreason: unclosed'), 'unclosed');
  assert.equal(holdReason('  ````\n  ```hold\n  reason: example\n  ```\n  ````\n'), undefined);
  assert.equal(holdReason('````\n```hold\n```\n````\nOn hold'), undefined);
  assert.equal(holdReason('~~~\n```hold\nreason: example\n```\n~~~\n'), undefined);
  assert.equal(unfenced('depends on #1\n```hold\nreason: depends on #2\n```\n~~~~\ndepends on #3\n~~~~~\n').trim(), 'depends on #1');
  assert.equal(holdReason('```ts\nx\n```\n\n```hold\nreason: after\n```'), 'after');
});
