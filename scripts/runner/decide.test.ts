import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, shouldReadGitHub, messageID, queueNotice, trainCandidate } from './decide.ts';
import type { Facts, SpecState } from './decide.ts';
import { parseSpecEditorMessage, parseSpecLensMessage } from './decide.ts';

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
test('review findings handled without a new head move on to smoke once the worker is idle', () => {
  const found = { reviews: [{ ...clean, result: 'FINDINGS' as const, text: 'F1' }], statuses: { 'orch-review/gpt': 'failure' } };
  const fresh = decide(facts(found));
  assert.equal(fresh.stage, 'FIXING');
  assert.equal(fresh.action.kind, 'prompt');
  if (fresh.action.kind !== 'prompt') return;
  const seen = [fresh.action.id];
  const active = facts({ ...found, seen });
  assert.deepEqual(decide(active), { stage: 'FIXING', action: { kind: 'none' } });
  active.worker!.active = false;
  const d = decide(active);
  assert.equal(d.stage, 'SMOKE');
  assert.equal(d.action.kind, 'prompt');
  if (d.action.kind === 'prompt') assert.equal(d.action.id, 'msg_orch_4_smoke_abc');
  // A worker that failed mid-fix is not "handled": it keeps the stopped notice and relaunch path.
  active.worker = { id: 'ses_orch_4', active: false, created: 0, idle: 100, failure: { reason: 'limit', limit: true } };
  const failed = decide(active);
  assert.equal(failed.stage, 'FIXING');
  assert.equal(failed.action.kind, 'notify');
  if (failed.action.kind === 'notify') assert.match(failed.action.text, /stopped 100/);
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
  const f = facts({ worker: { id: 'ses_orch_4', active: false, created: 0, idle: 100 },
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
    assert.equal(decide(f).stage, 'SMOKE');
  }
  assert.deepEqual(decide(facts({ tier: 'T3', ...reviewed })).action, { kind: 'review', round: 1, reviewers: ['opus'] });
  const f = facts({ tier: 'T3', reviews: [{ ...clean, head: 'old', result: 'FINDINGS' }, { ...clean, reviewer: 'opus', head: 'old' }] });
  assert.equal(decide(f).stage, 'SMOKE');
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
  const f = facts({ ci: 'failure',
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
  const f = facts({ pr: undefined, worker: { id: 'ses_orch_4', active: false, created: 0, idle: 100 } });
  let d = decide(f); assert.equal(d.action.kind, 'notify');
  if (d.action.kind === 'notify') f.seen.push(d.action.id);
  assert.equal(decide(f).action.kind, 'none');
  f.requests.push({ id: 'form_1', session: 'merge', text: 'question' });
  d = decide(f); assert.equal(d.action.kind, 'notify');
  if (d.action.kind === 'notify') { assert.match(d.action.text, /asks form_1/); f.seen.push(d.action.id); }
  assert.equal(decide(f).action.kind, 'none');
  f.requests = [{ id: 'perm_1', session: 'worker', text: 'shell resources' }];
  assert.equal(decide(f).action.kind, 'notify');
  f.requests = []; f.worker!.active = true; f.worker!.created = 0; f.commitTime = 0;
  d = decide(f); assert.equal(d.action.kind, 'notify');
  if (d.action.kind === 'notify') f.seen.push(d.action.id);
  assert.equal(decide(f).action.kind, 'none');
  f.now += 20 * 60_000; assert.equal(decide(f).action.kind, 'notify');
});
test('GitHub read schedule: fifth minute, recent idle, unseen request only', () => {
  const f = facts(); assert.equal(shouldReadGitHub(f), true);
  f.now += 60_000; assert.equal(shouldReadGitHub(f), false);
  f.worker!.active = false; f.worker!.idle = f.now - 60_000;
  assert.equal(shouldReadGitHub(f), true);
  f.worker!.idle = f.now - 120_000; assert.equal(shouldReadGitHub(f), false);
  f.requests = [{ id: 'perm', session: 's', text: 'ask' }]; assert.equal(shouldReadGitHub(f), true);
  f.seen.push(messageID('orch', 4, 'asks', 'perm')); assert.equal(shouldReadGitHub(f), false);
});
test('a clean last round does not make another review due on a later head', () => {
  const f = facts({ tier: 'T3', reviews: [{ ...clean, head: 'old' }, { ...clean, reviewer: 'opus', head: 'old' }] });
  assert.equal(decide(f).stage, 'SMOKE');
  f.reviews[0].result = 'FINDINGS';
  assert.equal(decide(f).stage, 'SMOKE');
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
    f.worker = { id: 'ses_orch_4', active: false, created: 0, idle: 100 };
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
test('spec decide: T1 ready, T2 review -> editor -> lens -> ready/questions', () => {
  assert.deepEqual(decide(specFacts('T1', spec())), { stage: 'SPEC', action: { kind: 'spec-ready' } });
  assert.deepEqual(decide(specFacts('T2', spec())), { stage: 'SPEC', action: { kind: 'spec-review', round: 1, reviewers: ['gpt'] } });
  assert.deepEqual(decide(specFacts('T2', spec({ reviews: [gptReview] }))), { stage: 'SPEC', action: { kind: 'spec-prompt', stage: 'editor', round: 1, attempt: 1 } });
  const edited = spec({ reviews: [gptReview], editors: [editorMarker] });
  assert.deepEqual(decide(specFacts('T2', edited)), { stage: 'SPEC', action: { kind: 'spec-prompt', stage: 'lens', round: 1, attempt: 1 } });
  assert.deepEqual(decide(specFacts('T2', spec({ ...edited, lenses: [{ round: 1, result: 'ready', text: 'ok\nLENS-RESULT ready' }] }))), { stage: 'SPEC', action: { kind: 'spec-ready' } });
  assert.deepEqual(decide(specFacts('T2', spec({ ...edited, lenses: [{ round: 1, result: 'questions', text: 'which?\nLENS-RESULT questions' }] }))), { stage: 'SPEC', action: { kind: 'spec-escalate', round: 1, questions: 'which?\nLENS-RESULT questions' } });
});
test('spec decide: T3 runs all three independent reviews before the editor', () => {
  assert.deepEqual(decide(specFacts('T3', spec())), { stage: 'SPEC', action: { kind: 'spec-review', round: 1, reviewers: ['gpt', 'opus', 'third'] } });
  const two = spec({ reviews: [gptReview, { reviewer: 'opus', round: 1, text: 'NO_FINDINGS' }] });
  assert.deepEqual(decide(specFacts('T3', two)), { stage: 'SPEC', action: { kind: 'spec-review', round: 1, reviewers: ['third'] } });
  const all = spec({ reviews: [...two.reviews, { reviewer: 'third', round: 1, text: 'NO_FINDINGS' }] });
  assert.deepEqual(decide(specFacts('T3', all)), { stage: 'SPEC', action: { kind: 'spec-prompt', stage: 'editor', round: 1, attempt: 1 } });
});
test('spec decide: gpt limit skipped goes straight to lens, round 2 is lens-only, active unit waits', () => {
  const skipped = spec({ reviews: [{ reviewer: 'gpt', round: 1, skipped: true, text: '' }] });
  assert.deepEqual(decide(specFacts('T2', skipped)), { stage: 'SPEC', action: { kind: 'spec-prompt', stage: 'lens', round: 1, attempt: 1 } });
  assert.deepEqual(decide(specFacts('T3', skipped)), { stage: 'SPEC', action: { kind: 'spec-prompt', stage: 'lens', round: 1, attempt: 1 } });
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
  assert.deepEqual(decide(specFacts('T2', stopped('editor', { final: 'table\nOperator questions: none' }))),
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
