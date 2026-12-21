import type { Review, Smoke, Facts, SpecReview, SpecEditor, SpecLens, SpecState } from './decide.ts';

export type Comment = { body: string; user?: { login: string }; author_association?: string; id?: number; created_at?: string };
export const authorizedComment = (c: Comment) => ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(c.author_association ?? '');
export const isSpecEscalation = (body: string) => /^orch-escalation\r?\nstage: SPEC\r?(?:\n|$)/.test(body);
export function escalatedSmokeReports(comments: Comment[]): number[] {
  return comments.filter(authorizedComment).filter(c => /^orch-escalation\r?\n/.test(c.body))
    .flatMap(c => [...c.body.matchAll(/^smoke-report: (\d+)\r?$/gm)].map(m => Number(m[1])));
}
// A release is valid only for the exact head it names; the caller compares it with the PR head.
// Only the first two lines carry the release; notes may follow.
export function mergeReleases(comments: Comment[]): string[] {
  return comments.filter(authorizedComment).flatMap(c => {
    const m = /^orch-merge-release\r?\nhead-sha: ([a-f0-9]{40})(?:\r?\n|$)/.exec(c.body.trimEnd());
    return m ? [m[1]] : [];
  });
}
export function parseComments(comments: Comment[]) {
  const reviews: Review[] = [], smokes: Smoke[] = [];
  for (const comment of comments) {
    const { body, id } = comment;
    // Only GitHub's repository-authorized roles may publish workflow records.
    if (!authorizedComment(comment)) continue;
    const review = /^orch-review\r?\nhead-sha: ([a-f0-9]+)\r?\nreviewer: (gpt|opus)\r?\nround: ([1-9]\d*)\r?\nresult: (FINDINGS|NO_FINDINGS)\r?\n([\s\S]+)$/.exec(body);
    if (review) reviews.push({ head: review[1], reviewer: review[2], round: Number(review[3]), result: review[4] as Review['result'], text: review[5] });
    const smoke = /^orch-smoke-report\r?\nhead-sha: ([a-f0-9]+)\r?\nresult: (PASS|FAIL|BLOCKED)\r?\nscenarios:\r?\n([\s\S]+)$/.exec(body);
    if (smoke) smokes.push({ ...(id === undefined ? {} : { id }), head: smoke[1], result: smoke[2] as Smoke['result'], text: smoke[3] });
  }
  return { reviews, smokes };
}

// Spec review markers live on Issue comments. Only authorized comments count.
export function parseSpecComments(comments: Comment[]): SpecState {
  const reviews: SpecReview[] = [], editors: SpecEditor[] = [], lenses: SpecLens[] = [];
  let latestSpecEscalation: { round: number; created_at?: string } | undefined;
  const decisions: string[] = [];
  const markerTimes: number[] = [];
  for (const comment of comments) {
    if (!authorizedComment(comment)) continue;
    const { body, created_at } = comment;
    const markerAt = created_at ? Date.parse(created_at) : NaN;
    const lines = body.split(/\r?\n/);
    if (lines[0] === 'orch-spec-review') {
      let i = 1;
      const reviewer = /^reviewer: (gpt|opus|third)$/.exec(lines[i] ?? '')?.[1] as SpecReview['reviewer'] | undefined;
      if (reviewer) i++;
      const round = Number(/^round: ([1-9]\d*)$/.exec(lines[i] ?? '')?.[1]);
      if (reviewer && round) {
        i++;
        let model: string | undefined;
        const m = /^model: ([^\r\n]+)$/.exec(lines[i] ?? '');
        if (m) { model = m[1]; i++; }
        const skipped = lines[i] === 'result: skipped (gpt limit)';
        if (skipped) i++;
        reviews.push({ reviewer, round, ...(model ? { model } : {}), ...(skipped ? { skipped: true } : {}), text: lines.slice(i).join('\n') });
        if (Number.isFinite(markerAt)) markerTimes.push(markerAt);
      }
    } else if (lines[0] === 'orch-spec-editor') {
      const round = Number(/^round: ([1-9]\d*)$/.exec(lines[1] ?? '')?.[1]);
      const text = lines.slice(2).join('\n');
      if (round && text.trim()) {
        editors.push({ round, text });
        if (Number.isFinite(markerAt)) markerTimes.push(markerAt);
      }
    } else if (lines[0] === 'orch-spec-lens') {
      const round = Number(/^round: ([1-9]\d*)$/.exec(lines[1] ?? '')?.[1]);
      const result = /^result: (ready|questions)$/.exec(lines[2] ?? '')?.[1] as SpecLens['result'] | undefined;
      if (round && result) {
        lenses.push({ round, result, text: lines.slice(3).join('\n') });
        if (Number.isFinite(markerAt)) markerTimes.push(markerAt);
      }
    } else if (isSpecEscalation(body)) {
      const round = Number(/^round: ([1-9]\d*)$/.exec(lines[2] ?? '')?.[1]);
      if (round) latestSpecEscalation = { round, created_at };
    } else if (/^orch-architect-decision\r?(\n|$)/.test(body) && created_at) {
      decisions.push(created_at);
    }
  }
  const maxMarkerRound = Math.max(0, ...[...reviews, ...editors, ...lenses].map(r => r.round));
  let round = Math.max(1, maxMarkerRound);
  if (latestSpecEscalation) {
    const escAt = latestSpecEscalation.created_at ? Date.parse(latestSpecEscalation.created_at) : NaN;
    const markerAt = markerTimes.length ? Math.max(...markerTimes) : NaN;
    const resolved = decisions.some(at => {
      const d = Date.parse(at);
      if (!Number.isFinite(d)) return false;
      if (Number.isFinite(escAt) && d > escAt) return true;
      // A repaired escalation comment can be posted after a decision that already resolved it;
      // a decision newer than every stage marker still advances past that escalation round.
      return Number.isFinite(markerAt) && d > markerAt && (!Number.isFinite(escAt) || d < escAt);
    });
    if (resolved) round = Math.max(round, latestSpecEscalation.round + 1);
  }
  return { reviews, editors, lenses, round };
}

export function ciFacts(checks: any[], statuses: any[]): Pick<Facts, 'ci' | 'ciFailures'> {
  // The runner's own review statuses must not deadlock CI after findings.
  const latest = new Map<string, any>();
  for (const s of statuses) if (!s.context.startsWith('orch-review/') && !latest.has(s.context)) latest.set(s.context, s);
  const runs = new Map<string, any>();
  for (const c of checks) {
    const key = `${c.app?.id}/${c.name}`;
    if (!runs.has(key) || runs.get(key).id < c.id) runs.set(key, c);
  }
  const states = [...latest.values()].map(s => s.state);
  for (const c of runs.values()) states.push(c.status !== 'completed' ? 'pending' : ['success', 'neutral', 'skipped'].includes(c.conclusion) ? 'success' : 'failure');
  const line = (...fields: unknown[]) => fields.map(v => String(v ?? '').replace(/[\r\n]+/g, ' ')).join(' | ');
  const ciFailures = [
    ...[...runs.values()].filter(c => c.status === 'completed' && !['success', 'neutral', 'skipped'].includes(c.conclusion)).map(c => line(c.name, c.conclusion, c.details_url)),
    ...[...latest.values()].filter(s => ['failure', 'error'].includes(s.state)).map(s => line(s.context, s.state, s.target_url)),
  ].slice(0, 10);
  const ci = states.some(s => ['failure', 'error'].includes(s)) ? 'failure'
    : states.length && states.every(s => s === 'success') ? 'success' : 'pending';
  return { ci, ciFailures };
}

export function ciState(checks: any[], statuses: any[]): Facts['ci'] {
  return ciFacts(checks, statuses).ci;
}

export function tierOfOptional(body: string): Facts['tier'] | undefined {
  const tier = /```complexity-tier\s*\n\s*tier:\s*(T[123])\b/.exec(body)?.[1];
  return tier as Facts['tier'] | undefined;
}

export function tierOf(body: string): Facts['tier'] {
  const tier = tierOfOptional(body);
  if (!tier) throw new Error('Issue has no valid complexity-tier fence; orchestrator must correct the Issue.');
  return tier;
}

export function smokeNotApplicable(body: string): boolean {
  const plan = /^```smoke-test-plan[^\S\r\n]*\r?\n([\s\S]*?)^```[^\S\r\n]*\r?$/m.exec(body)?.[1];
  return plan !== undefined && /^[\t ]*not-applicable:[\t ]*true[\t ]*\r?$/m.test(plan);
}

export function reviewerResult(output: string): { result: Review['result']; text: string } | undefined {
  const end = '\norch-review-complete';
  if (!output.trimEnd().endsWith(end)) return;
  const text = output.trimEnd().slice(0, -end.length).trim();
  if (!text) return;
  if (/(?:^|\n)NO_FINDINGS\s*$/.test(text)) return { result: 'NO_FINDINGS', text };
  if (/\bP[012]\b/.test(text) && /evidence/i.test(text) && /recommendation/i.test(text)) return { result: 'FINDINGS', text };
}
// A spec reviewer output must either say NO_FINDINGS or carry structured findings;
// an arbitrary nonempty message is not a completed review.
export function specReviewerResult(output: string): { result: 'NO_FINDINGS' | 'FINDINGS'; text: string } | undefined {
  const text = output.trim();
  if (!text) return;
  if (/^\s*NO_FINDINGS\s*$/m.test(text)) return { result: 'NO_FINDINGS', text };
  if (/\bP[012]\b/.test(text) && /evidence/i.test(text) && /recommendation/i.test(text)) return { result: 'FINDINGS', text };
}
