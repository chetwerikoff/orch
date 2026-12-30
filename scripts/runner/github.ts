import type { Review, Smoke, Facts, SpecReview, SpecEditor, SpecLens, SpecState, Finding, FindingsComment, DispositionLine, DecisionComment, ProgressWake } from './decide.ts';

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
    const { body, id, created_at } = comment;
    // Only GitHub's repository-authorized roles may publish workflow records.
    if (!authorizedComment(comment)) continue;
    const review = /^orch-review\r?\nhead-sha: ([a-f0-9]+)\r?\nreviewer: (gpt|opus)\r?\nround: ([1-9]\d*)\r?\nresult: (FINDINGS|NO_FINDINGS)\r?\n([\s\S]+)$/.exec(body);
    if (review) reviews.push({ head: review[1], reviewer: review[2], round: Number(review[3]), result: review[4] as Review['result'], text: review[5], ...(id === undefined ? {} : { id }), ...(created_at ? { created_at } : {}) });
    const smoke = /^orch-smoke-report\r?\nhead-sha: ([a-f0-9]+)\r?\nresult: (PASS|FAIL|BLOCKED)\r?\nscenarios:\r?\n([\s\S]+)$/.exec(body);
    if (smoke) smokes.push({ ...(id === undefined ? {} : { id }), head: smoke[1], result: smoke[2] as Smoke['result'], text: smoke[3] });
  }
  return { reviews, smokes };
}

const cleanFieldId = (value: string) => value.trim().replace(/^[*`_\s]+|[*`_:\s]+$/g, '').split(/\s+/)[0] ?? '';
const fieldValue = (line: string, name: string): string | undefined => {
  const match = new RegExp(`^\\s*(?:[-*+]\\s+|\\d+[.)]\\s+)?[*\`]*${name}[*\`]*\\s*:\\s*[*\`]*\\s*(.*?)\\s*$`, 'i').exec(line);
  return match ? match[1] : undefined;
};
// One `severity:` field line is one finding. Its id is the nearest `id:` field,
// `### <id>` heading or bold-only `**<id>**` line since the previous finding.
export function reviewFindings(review: Pick<Review, 'reviewer' | 'result' | 'text'>): Finding[] {
  if (review.result !== 'FINDINGS') return [];
  const findings: Finding[] = [];
  let pendingId: string | undefined;
  for (const line of review.text.split(/\r?\n/)) {
    const severityValue = fieldValue(line, 'severity');
    if (severityValue !== undefined) {
      const token = /(?:^|[^A-Za-z0-9])P([0-9])(?![A-Za-z0-9])/.exec(severityValue);
      findings.push({ reviewer: review.reviewer, id: pendingId ?? `#${findings.length + 1}`, severity: token ? `P${token[1]}` : 'P?' });
      pendingId = undefined;
      continue;
    }
    const idValue = fieldValue(line, 'id');
    if (idValue !== undefined) {
      const id = cleanFieldId(idValue);
      if (id) pendingId = id;
      continue;
    }
    const heading = /^\s*#{3}(?!#)\s+(\S+)/.exec(line);
    if (heading) {
      const id = cleanFieldId(heading[1]);
      if (id) pendingId = id;
      continue;
    }
    const bold = /^\s*(?:[-*+]\s+)?\*\*([^*]+)\*\*\s*$/.exec(line);
    if (bold) {
      const id = cleanFieldId(bold[1]);
      if (id) pendingId = id;
    }
  }
  if (!findings.length) return [{ reviewer: review.reviewer, id: '#1', severity: 'P?' }];
  return findings;
}

export function parseFindingsComments(comments: Comment[]): FindingsComment[] {
  const result: FindingsComment[] = [];
  for (const comment of comments) {
    if (!authorizedComment(comment)) continue;
    const lines = (comment.body ?? '').split(/\r?\n/);
    if (lines[0] !== 'orch-findings') continue;
    const round = /^round:\s*([1-9]\d*)\s*$/.exec(lines[1] ?? '')?.[1];
    if (!round) continue;
    const entries: DispositionLine[] = [];
    for (const line of lines.slice(2)) {
      const match = /^(\S+) (\S+) (\S+): (fixed|declined)(?::\s*(.*))?$/.exec(line.trim());
      if (!match) continue;
      entries.push({ reviewer: match[1], id: match[2], severity: match[3], kind: match[4] as DispositionLine['kind'], ...(match[5] === undefined ? {} : { reason: match[5] }) });
    }
    result.push({ ...(comment.id === undefined ? {} : { id: comment.id }), ...(comment.created_at ? { created_at: comment.created_at } : {}), round: Number(round), lines: entries });
  }
  return result;
}

export function parseDecisions(comments: Comment[]): DecisionComment[] {
  return comments.filter(c => authorizedComment(c) && /^orch-architect-decision\r?(\n|$)/.test(c.body ?? ''))
    .map(c => ({ ...(c.id === undefined ? {} : { id: c.id }), ...(c.created_at ? { created_at: c.created_at } : {}), body: c.body }));
}

export type DeclineOrder = { reviewer: string; id: string };
export type DeclineDecision = { kind: 'accepted' } | { kind: 'fix'; names?: DeclineOrder[] };
export function parseDecisionDeclines(body: string): DeclineDecision | undefined {
  let result: DeclineDecision | undefined;
  for (const raw of body.split(/\r?\n/)) {
    const match = /^declines: (accepted|fix)(?:[ \t]+(.+?))?\s*$/.exec(raw.trimEnd());
    if (!match) continue;
    if (match[1] === 'accepted') { result = { kind: 'accepted' }; continue; }
    const rest = match[2]?.trim();
    if (!rest) { result = { kind: 'fix' }; continue; }
    const entries = rest.split(',').map(part => part.trim()).filter(Boolean);
    const names = entries.map(entry => {
      const pair = /^(\S+) (\S+)$/.exec(entry);
      return pair ? { reviewer: pair[1], id: pair[2] } : undefined;
    });
    result = names.length && names.every(Boolean) ? { kind: 'fix', names: names as DeclineOrder[] } : { kind: 'fix' };
  }
  return result;
}

export function parseArchitectWakeBases(comments: Comment[]): string[] {
  return comments.filter(authorizedComment).flatMap(c => {
    const match = /^orch-architect-wake (\S+)$/.exec((c.body ?? '').trim());
    return match ? [match[1]] : [];
  });
}

export function parseProgressWakes(comments: Comment[]): ProgressWake[] {
  return comments.filter(authorizedComment).flatMap(c => {
    const lines = (c.body ?? '').trim().split(/\r?\n/);
    const field = (name: string) => lines.find(l => l.startsWith(`${name}: `))?.slice(name.length + 2);
    const head = field('head'), step = field('step');
    if (lines[0] !== 'orch-progress-wake' || !head || !step) return [];
    return [{ head, step, headClock: Number(field('head-clock') ?? 0), stepClock: Number(field('step-clock') ?? 0) }];
  });
}

// Spec review markers live on Issue comments. Only authorized comments count.
export function parseSpecComments(comments: Comment[]): SpecState {
  const reviews: SpecReview[] = [], editors: SpecEditor[] = [];
  const lensEntries: { lens: SpecLens; order: number }[] = [];
  const editorOrder = new Map<number, number>();
  let latestSpecEscalation: { round: number; created_at?: string } | undefined;
  const decisions: string[] = [];
  const markerTimes: number[] = [];
  let order = 0;
  for (const comment of comments) {
    if (!authorizedComment(comment)) continue;
    order++;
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
        editorOrder.set(round, order);
        if (Number.isFinite(markerAt)) markerTimes.push(markerAt);
      }
    } else if (lines[0] === 'orch-spec-lens') {
      const round = Number(/^round: ([1-9]\d*)$/.exec(lines[1] ?? '')?.[1]);
      const result = /^result: (ready|questions)$/.exec(lines[2] ?? '')?.[1] as SpecLens['result'] | undefined;
      if (round && result) {
        lensEntries.push({ lens: { round, result, text: lines.slice(3).join('\n') }, order });
        if (Number.isFinite(markerAt)) markerTimes.push(markerAt);
      }
    } else if (isSpecEscalation(body)) {
      const round = Number(/^round: ([1-9]\d*)$/.exec(lines[2] ?? '')?.[1]);
      if (round) latestSpecEscalation = { round, created_at };
    } else if (/^orch-architect-decision\r?(\n|$)/.test(body) && created_at) {
      decisions.push(created_at);
    }
  }
  // A lens marker before its round's editor marker is stale (for example a pre-upgrade
  // skipped-GPT T3 round); lens-only rounds with no editor keep their lens result.
  const lenses = lensEntries
    .filter(({ lens, order }) => {
      const edited = editorOrder.get(lens.round);
      return edited === undefined || order > edited;
    })
    .map(({ lens }) => lens);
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

export function predecessorNumbers(body: string | null | undefined): number[] {
  return [...new Set([...(body ?? '').matchAll(/depends on #(\d+)/gi)].map(m => Number(m[1])))];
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

// A top-level fenced block, backtick or tilde; an unclosed one runs to the end.
const fences = /^ {0,3}(([`~])\2{2,})([^\r\n]*)\r?\n([\s\S]*?)(?:^ {0,3}\1\2*[^\S\n]*$|(?![\s\S]))/gm;
// The text of a top-level `hold` fence, undefined without one. Fences are consumed in
// order, so an example quoted inside a longer or tilde fence does not hold the Issue.
export function holdReason(body: string | null | undefined): string | undefined {
  for (const [, , char, info, text] of (body ?? '').matchAll(fences)) {
    if (char === '`' && info.trim() === 'hold') return text.replace(/^\s*reason:/, '').trim();
  }
}
export const unfenced = (body: string | null | undefined) => (body ?? '').replace(fences, '');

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
