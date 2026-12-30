# Spec review

The author writes the Issue spec and its tier ([tiering](tiering.md)). The author
never adjudicates review findings: authors tend to defend or over-accept their own
text. Reviewers never apply their own findings, except the lens (below).

## Per tier

| Tier | Stages (in order) |
| --- | --- |
| T1 | None. The spec goes straight to a worker. |
| T2 | GPT review → lens. |
| T3 | GPT review + third-model review (parallel, independent) → editor → lens. |

- Parallel reviewers do not see each other's output.
- There is no separate Opus reviewer: on T2 the lens is the Opus pass; on T3 the
  editor reviews the spec itself before it reads the findings, and the lens
  follows.

## Author

Besides the spec body, the author writes a short **Decisions and non-goals**
section, one line per decision. The editor, the lens and the worker need it.

## Reviewers

Each reviewer uses [`prompts/draft-review.md`](../prompts/draft-review.md): it looks
for contradictions, infeasibility, unnecessary machinery, and
material gaps against the live spec and repository. One output per reviewer,
findings with id, severity, evidence, and recommendation.

## Editor

T3 only. A fresh Opus session. Input: the spec, all reviewer outputs, targeted
repo reads. It works in this order:

1. Read the Issue body and the code, not the reviewer comments, and note its own
   findings by the check list of
   [`prompts/draft-review.md`](../prompts/draft-review.md).
2. Read the GPT and third-model comments and give every finding, its own included
   (source tag `opus`), a disposition.
3. Apply the accepted edits in one update.

Disposition rules, also used by the T2 lens:

- Every finding is a proposal, not an instruction. For each one record a
  disposition, one line of reason, and the source tag (`opus`, `gpt`, `third`,
  `lens`):
  - **accept** — real contradiction, infeasibility, contract, security, scope, or
    acceptance gap; fix it;
  - **partial** — the defect is real but the remedy is over-prescribed; fix only
    the required outcome, in the cheapest sufficient way;
  - **reject** — speculative, stylistic, disproportionate, or out of scope.
- A reject reason cites evidence the reviewer could read: a file:line, the Issue
  text, or a recorded decision. "Intentional" or "out of scope" without such
  evidence is not a reason. When the evidence exists only outside the material
  the reviewer could read, the finding goes to the operator questions instead.
  Do not add context to the spec only to satisfy a zero-context reviewer.
- Accepted and partial findings are applied to the Issue body by the editor
  directly.
- Each reviewer runs once per spec. There is no second review pass after the
  editor; the lens is the last check.
- Accepting a finding that adds machinery (gate, store, queue, watcher, lease,
  retry, persistent state) requires naming the invariant that breaks without it.
- Questions about intent or scope are not decided: they are collected for the
  operator.

## Lens

A fresh Opus session, always last, on the edited spec. Its job is the opposite of
the reviewers': **cut overengineering and prove the task is feasible as written.**
Its checks:

1. Contradictions.
2. Feasibility as written, checked against the live code on `main` (cite
   file:line; probe the real tool or API when the spec depends on a field or
   behaviour that may not exist).
3. Machinery: give every mechanism a verdict `keep`, `cut`, or `simplify`, with
   the cheapest sufficient alternative. A mechanism stays only with a concrete
   invariant that existing authoritative state cannot protect.
4. Material gaps (recovery, rollout, acceptance) — added only in the cheapest
   sufficient form.

On T2, when the round has a GPT review and no editor comment, the lens works in
this order:

1. Read the Issue body and the code, not the reviewer comments, and note its own
   findings from the checks above.
2. Read the reviewer comments and give every finding a disposition under the
   [Editor rules](#editor), rejecting needless ones.
3. Apply its own and the accepted edits in one update.
4. Reread the whole result once and fix what it finds.

The disposition table is then part of the lens's final message, before its last
line `LENS-RESULT ready|questions`.

The lens **applies its own results** to the Issue body: it already holds the live
code context, and handing it to another agent wastes it. When fixing an
infeasible condition needs a choice the code does not settle, the lens asks the
operator instead of guessing.

## Driver

The runner drives these stages from live GitHub facts; there is no separate spec
chain script.

- **Candidates.** On each scheduled tick the runner lists open Issues and takes
  those with a valid `complexity-tier` fence and none of `orch:ready`,
  `orch:active`, `orch:escalated` (PRs are dropped). An Issue with a
  [`hold` fence](issue-template.md) is not a candidate, whatever its tier: no
  spec stage and no `orch:ready` until the fence is deleted
  ([wake](runner.md#architect-wakes)). A T1 candidate gets
  `orch:ready`. Every other candidate is at its tier's first missing stage of
  the current round: round 1 runs the tier's stages in order, and round k ≥ 2 is
  lens-only. `tick --dry-run` prints each candidate's stage and proposed action
  without running it.
- **State.** The runner records each stage as an authorized Issue comment whose
  first line is its marker:
  - `orch-spec-review` with `reviewer: gpt|opus|third`, `round: <k>`, `model:
    <used>`, and the reviewer's findings; a GPT usage limit posts `result:
    skipped (gpt limit)` instead. T2 runs GPT; T3 runs GPT and the
    `ORCH_REVIEW_THIRD_MODEL` reviewer in parallel. Existing `reviewer: opus`
    comments still parse and are given to the editor; a T3 round in progress
    continues without waiting for a missing Opus review. On T2 a round whose GPT
    marker is skipped goes straight to the lens; on T3 it counts as that reviewer
    done, so the round still waits for the third-model review, then runs the
    editor and the lens. A lens marker posted before its round's editor marker is
    ignored; the round runs the lens again after the editor. A T2 round begun with
    an editor finishes: an active editor unit is waited for, its comment is still
    read, and the lens runs after it.
  - `orch-spec-editor` with `round: <k>` and the editor's final message, which
    ends with `Operator questions: none` or its list.
  - `orch-spec-lens` with `round: <k>`, `result: ready|questions`, and the lens's
    final message, which ends with `LENS-RESULT ready|questions`.
  Editor and lens run as fresh detached Claude Code Opus high units in the
  operator checkout on `main`. They edit the Issue
  body themselves but post no comments or labels; the runner posts their final
  message and owns labels. A stopped unit with no parseable result is prompted
  once more in the same session, then escalated with `stage: SPEC` and `reason:
  <stage> produced no result`.
- **Outcomes.** A lens `ready` adds `orch:ready`. A lens `questions` adds
  `orch:escalated` and posts `orch-escalation` with `stage: SPEC`, `round: <k>`,
  and the lens's questions, which wakes the architect. An interruption before
  the label is rederived on the next tick from the marker. An interruption after
  the label but before its comment is recovered on the next scheduled tick from
  the marker or the exhausted unit before any resume or wake. A newer authorized
  `orch-architect-decision` removes `orch:escalated` without adding
  `orch:active`; the Issue becomes a candidate again and starts lens round k+1.
- **Outages.** A reviewer output must say `NO_FINDINGS` or carry structured
  findings; any other outcome or failed run posts no marker and sends a
  `review-outage` notice to the orchestrator, and the next scheduled tick retries
  the missing reviewer. The GPT usage limit is the separate skipped marker above.
  A Claude usage limit, of a reviewer or of an editor or lens unit, is waited out
  ([runner.md](runner.md#claude-usage-limits)).

## Done

The spec is ready for a worker when the last stage of its tier has applied its
edits and no operator question is open. The runner adds `orch:ready` from the
lens result (T1: from the published Issue), even while a `depends on #N` is still
open: the label means the spec is done; admission follows
[dependent Issues](flow.md#dependent-issues). With an open operator question the lens asks it and the
runner escalates instead of adding `orch:ready`.
