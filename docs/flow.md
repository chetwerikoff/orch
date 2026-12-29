# Execution flow

From a ready spec to a merged PR. There is no per-Issue LLM manager. A script (the
runner) drives every deterministic transition; LLMs act only where judgment is
needed. Agents keep no workflow memory between calls.

## Runner

Commands and timer setup: [runner.md](runner.md).

- Runs every few minutes (and once on demand). Stateless: each run derives every
  active Issue's stage from GitHub facts and takes at most one next action per
  Issue.
- The runner publishes review results (see [Review](#review)); reviewers never
  write to GitHub. Results for an older head are ignored. The smoke report is a
  PR comment from the worker (see [Smoke](#smoke)).
- A second run, a crash, or a restart is harmless: the stage is recomputed and
  actions are keyed by head SHA.

## Stages

```
QUEUED    --orchestrator admits-->              WORKING  (worker in own worktree)
WORKING   --PR is non-draft-->                  CI
CI        --red on head-->                      FIXING
CI        --green, review due-->                REVIEW   (status on head)
CI        --green, no review due-->             SMOKE    (worker, in its PR checkout)
REVIEW    --clean-->                            SMOKE
REVIEW    --findings-->                         FIXING (disposition, then CI, then SMOKE; no new round)
REVIEW    --worker cannot fix-->                ESCALATED (orchestrator, on asks/stopped notice)
SMOKE     --same-PR PASS exists-->              READY    (CI green on current head)
SMOKE     --fail (1st)-->                       FIXING
SMOKE     --fail (2nd)-->                       ESCALATED
SMOKE     --BLOCKED (not previously escalated)--> ESCALATED
FIXING    --new head pushed-->                  CI
READY     --merge run (agent on a failed step)--> MERGED
READY     --behind / conflict-->                FIXING
READY     --orch:merge-gate, no release for head--> HELD   (notify orchestrator once per head)
READY     --blocking decline unsettled-->       HELD   (architect wake once per basis; no notice)
HELD      --release comment for head / decline settled--> READY
CI        --green, predecessor open-->          HELD     (dependent Issue: no review, smoke or merge)
CI        --green, predecessor abandoned-->     ESCALATED
HELD      --predecessor landed-->               REVIEW   (next scheduled tick)
READY(2+) --runner builds one train-->          TRAIN    (one CI run on the train branch)
TRAIN     --green and current-->                MERGED   (main fast-forwards; Issues close)
TRAIN     --red-->                              FIXING   (members fall back to the per-PR path)
TRAIN     --main moved / member drift-->        deleted (next scheduled tick may rebuild)
any       --worker owes work, session stopped-->  notify orchestrator
any       --session running, no new head 20m-->  notify orchestrator (again every 20m)
any       --running, head clock 60m/120m-->      architect wake
any       --running, step clock 120m/240m-->     architect wake
```

- **Done signal:** the PR leaving draft, not the worker's report.
- **Work in progress is pushed.** While a worker has uncommitted changes, it
  commits and pushes them to its branch at least every 30 minutes and before any
  long command, and opens the draft PR with the first push. Failing tests are fine
  in a draft; the commit subject starts with `WIP:`.
- **Order:** CI → review → smoke. A review is due until its one round is complete.
  A smoke fix goes back through CI to smoke, not to a new review round.
- **Fixes:** the same worker session applies review and smoke findings. After a
  findings prompt it ends the turn with one new PR comment: first line
  `orch-findings`, second line `round: <k>`, then one line per finding
  `<reviewer> <finding id> <severity>: fixed` or
  `<reviewer> <finding id> <severity>: declined: <reason>`. Only authorized
  comments of that round count; each finding's newest line counts, so a later
  comment may list only what it changes. Severity is read from the review, not
  the worker's copy. The findings prompt lists the `<reviewer> <finding id>
  <severity>` keys. A declined P2 or lower is settled at once. A declined P0/P1,
  a declined finding with unreadable severity, a missing disposition after one
  missing-lines prompt (keyed by the reviewed head), or a finding marked `fixed`
  while the head did not change (judged only while the worker is idle) is a
  blocking decline: it wakes the architect once per basis comment and holds only
  the merge, while CI and smoke still run. A push with fixed and declined
  findings keeps the same hold on the new head. If the session is dead or
  compacted, start a fresh worker in the same worktree from the Issue, the PR,
  and the findings.
- **Architect decision on declines.** An authorized `orch-architect-decision`
  PR or Issue comment newer than the basis comment (newest disposition comment,
  or newest review comment of the round when none) with `declines: accepted`,
  `declines: fix`, or `declines: fix <reviewer> <finding id>, ...` settles the
  blocking declines. `accepted` settles all; `fix` sends the decision to the
  worker and keeps ordered findings open at stage `FIXING` until a newer
  `orch-findings` line for each; other blocking declines are accepted. A name
  that matches no finding of the round makes the line plain `declines: fix`. A
  decline the architect accepted stays settled. A wake is not an escalation: the
  Issue keeps `orch:active` and gets no `orch:escalated`.
- **Review rounds:** every tier gets 1 round. After it the worker applies the
  findings, CI runs on the new head, then smoke; there is no extra review of
  the fix. A settled finding on the reviewed head turns its red
  `orch-review/*` status to success (`only P2 declined` or naming the architect
  decision comment); no PR merges with an unresolved red status on its head.
- **PR reviewers per tier:** T1 and T2 get the GPT reviewer; T3 gets the GPT and
  Opus reviewers in parallel, independent of each other.
  Reviewers use [`prompts/pr-review.md`](../prompts/pr-review.md).
- **Merge:** on READY a scheduled tick starts the
  [merge run](runner.md#merge-run), a script. It merges the PR
  with a merge commit (`gh pr merge --merge`, never squash or rebase),
  adopts the merged `main` in the operator checkout, runs the project's own
  steps, and removes the worker's worktree and branches. A failed step starts a
  fresh merge agent with that step and its output. In a project without
  `scripts/orch-merge-steps` on `main` the merge agent does all of it. After the
  merge, `orch:active` stays until nothing is left to clean up or the last merge
  attempt has stopped ([panes](runner.md#panes)). With two or more ready PRs the
  runner lands them as one [merge train](#merge-train) instead. If the merge agent
  stops on a provider usage limit, the next model of `ORCH_MERGE_MODELS` takes
  the same head (with merge steps, after a run that fails again); any other stop
  before the merge escalates. A blocking
  decline holds the merge at `HELD` in place of `merge` with no orchestrator
  notice; this hold and `orch:merge-gate` are independent and both must be
  released, with the same merge-session cutoff.
- **Merge gate.** An Issue labelled `orch:merge-gate` holds its ready PR. The
  architect or operator adds it and states the release condition in the Issue's
  Decisions. In place of `merge`, the runner returns HELD and queues one `held`
  notice per head to the orchestrator; every earlier branch (CI, review, smoke,
  behind/conflict) runs unchanged. A release is a PR comment from an authorized
  author (the repository role only, not the agent's identity):

  ```text
  orch-merge-release
  head-sha: <full 40-hex sha>
  ```

  Only the first two lines count; notes or reasons may follow. It is valid only
  for the current PR head; a new head needs a new release. A
  HELD PR gets no merge agent and joins no train (it is not a train candidate;
  an existing train holding it is deleted as stale). **Cutoff:** the gate applies
  only while no merge session exists for the head; an active merge run counts as
  one, and a run that ended without a merge or an agent does not. A started session is not
  recalled (the operator stops it), and a stopped one escalates as usual. A HELD
  Issue keeps `orch:active` until it merges or is escalated.
- **Reviewer outage** is retried on the next run and does not consume a round. A GPT
  reviewer usage limit is not an outage: the runner reruns the review in the same
  tick on `ORCH_REVIEW_FALLBACK_MODEL` ([runner.md](runner.md)).
- **Claude usage limit.** A session whose turn a Claude usage limit ended is held
  until the reset and resumed once; it uses no attempt and escalates nothing
  ([runner.md](runner.md#claude-usage-limits)).
- **Escalation** goes to the orchestrator and, from there, to the architect, who
  asks the operator only for what the system lacks. The
  runner never tries to resolve an unusual case itself. A BLOCKED smoke report
  escalates once, recorded by `smoke-report: <PR comment id>` in the Issue's
  authorized `orch-escalation` comment; `runner start <N>` resumes and reruns
  smoke. An authorized `orch-architect-decision` or `orch-merge-release` comment newer
  than the `orch:escalated` label resumes the Issue on the next scheduled tick: the
  runner restores `orch:active`, drops `orch:escalated`, and answers a pending worker
  request with the decision ([runner.md](runner.md#architect-wakes)). The runner wakes the architect for escalations older than one hour
  and failed orchestrator turns; [runner.md](runner.md#architect-wakes) owns delivery.
- **Worker supervision** is the orchestrator's judgment, not the runner's. The
  runner only notices facts and notifies the orchestrator: the worker owes work
  (WORKING, FIXING, SMOKE) but its session stopped without a question; it waits
  on a question or a permission; or it runs with no new head for 40 minutes
  (the head clock below) or after 3 compactions before that. The
  orchestrator looks at what the worker is doing (looping on one test, off task)
  and decides: continue, relaunch, or escalate to the operator. The runner never
  sends `continue` or relaunches a worker on its own. A worker idle for 15
  minutes with no runner action gets one more `stopped` notice
  ([runner.md](runner.md#orchestrator-notices)).
- **Worker clocks.** A **step start** is the time of the newest runner prompt
  delivered to the worker (any of its `msg_<key>_<N>_…` IDs except `say`). The
  **head clock** runs from the later of step start and the HEAD commit, the
  **step clock** from step start regardless of new heads. An active worker whose
  head clock passes 60 or 120 minutes, or step clock 120 or 240, reaches the
  architect by itself, whatever the orchestrator concludes: it decides to
  continue, narrow, split, change model or relaunch. The wake is not an
  escalation and needs no reply ([runner.md](runner.md#architect-wakes)).

## Dependent Issues

A dependent Issue starts on its predecessor's branch as soon as the predecessor's
PR leaves draft; its review and merge wait for the predecessor to land.

- **Predecessor:** every number that follows `depends on #` anywhere in the Issue
  body, case-insensitive.
- **State,** from live facts. *Landed:* a PR of `orch/M` is merged, or Issue M is
  closed and `orch/M` never had a PR. *Abandoned:* Issue M is closed and its
  `orch/M` PRs are all closed unmerged. *Open:* anything else.
- **Admission** applies only when `start` has to create the worktree. With every
  predecessor landed the base is `origin/main`. With exactly one open
  predecessor that has a non-draft open PR, and none abandoned, the base is
  `origin/orch/M`, only if that branch contains the PR head of every landed
  predecessor (GitHub `compare` of the two PR heads; a predecessor closed without
  a PR adds no check). The head, not the merge commit: a stacked `orch/M` has the
  code without it. The runner does not merge `main` into M; the Issue becomes
  admissible when M gets that code or lands. Otherwise `start` refuses before any
  effect and names the blocking Issues and the missing predecessors. `start`
  fetches the base, `main` included, before it creates the worktree. An existing
  worktree is reused without a check. The `queue` notice leaves out the Issues
  `start` would refuse over an open predecessor; one with an abandoned
  predecessor stays listed.
- **Worker.** While an open predecessor has a non-draft PR, the start prompt says
  to merge `origin/orch/M` when it moves and not to merge `origin/main` before
  `orch/M` is merged.
- **Hold.** While a predecessor is open, a non-draft PR with green CI is `HELD`:
  no review, smoke or merge, and no train membership. Red CI gets the usual fix
  prompt. The runner sends no update-from-main prompt: merging `main` early gives
  `origin/main...<head>` two merge bases and brings the predecessor's code back
  into the review diff. No label and no `held` notice; the tick line names the
  predecessor.
- **Release** is derived: once the predecessor has landed, the next scheduled tick
  takes the normal path. This relies on PRs landing as merge commits, so
  `origin/main...<head>` then shows only this Issue's changes, without a rebase.
- **Prompt after a landing.** For an `orch:active` Issue whose PR is missing or
  a draft, whose worker is idle and whose predecessors have all landed, the
  runner prompts the worker when its worktree HEAD lacks the merge commit of at
  least one of them: merge `origin/main` and go on. One prompt names all of them,
  once per worker session. A merge commit missing from the local clone counts as
  missing from the branch; a predecessor that landed without a PR is ignored. It
  goes before the CI-done prompt and any `stopped` notice; a usage-limit hold or
  resume goes before it, and a pending worker question blocks it.
- **Abandoned predecessor:** a non-draft PR with green CI escalates instead of
  holding; so does one that conflicts with `main` without red CI, because a
  conflicting PR gets no CI run. The architect orders any rework, removes the `depends on #M` text from
  the Issue body, and resumes the Issue.
- An Issue with two open predecessors is not admitted. A chain needs no extra
  rule: the same hold applies to each link.

## Review

- The runner starts each reviewer with the PR, the Issue (including its
  authorized `orch-architect-decision` comments), and the exact head SHA,
  and takes the reviewer's text output (`opencode2 run` for GPT, Claude Code
  print mode for Opus). The reviewer has no GitHub write access and changes
  nothing.
- The runner posts one PR comment per reviewer and round, starting with the line
  `orch-review`:

  ```text
  orch-review
  head-sha: <SHA the runner gave the reviewer>
  reviewer: gpt | opus
  round: <N>
  result: FINDINGS | NO_FINDINGS
  <reviewer text>
  ```

  `result` is `NO_FINDINGS` only when the reviewer's output says `NO_FINDINGS`.
  Then the runner sets a commit status on that SHA. Round counts come from these
  comments.
- A PR or spec reviewer that finishes without error but whose non-empty text the
  runner cannot parse is asked once, in the same session, to restate its result.
- Empty or failed reviewer output, or a restated answer that fails, is still
  unusable, or says `NO_FINDINGS` after a first text with a `### F<n>` finding,
  is a reviewer outage: nothing is posted, and the next run retries.

## Smoke

Same model as orchestrator-pack.

- The Issue declares a `smoke-test-plan` ([template](issue-template.md)):
  ordered scenarios with `action` and `expected`, or `not-applicable` with a
  reason for text-only work.
- A plan with `not-applicable: true` counts as a smoke PASS: after review is
  complete and current-head CI is green, the runner goes straight to READY
  without prompting the worker or requiring a smoke report. A branch behind
  main or conflicting still goes to FIXING.
- For executable plans, the **worker (PR owner)** runs every scenario in order,
  in its own PR checkout, after review is done and CI is green. No other agent
  repeats them.
- The worker publishes one PR comment starting with the line `orch-smoke-report`:

  ```text
  orch-smoke-report
  head-sha: <git rev-parse HEAD of the exercised checkout>
  result: PASS | FAIL | BLOCKED
  scenarios:
    - action: <exact Issue action> | expected: <exact Issue expected> | observed: <what happened> | outcome: pass|fail
  ```

  A PASS lists every declared scenario in plan order with identical
  `action | expected` text. A FAIL or BLOCKED lists the executed prefix and ends on
  the failing row. No secrets or private data in the report.
- **A same-PR PASS stays valid across later heads.** Required CI is always bound
  to the current head.

## Merge train

Two or more ready PRs land together as one train instead of N sequential
merge-and-update rounds: N ready PRs cost one CI run and no worker update
turns. The runner owns the train; an LLM acts only when adoption or cleanup needs
an agent. Operational details (facts reads, branch name, notices, credentials,
dry-run output, REST cost): [runner.md](runner.md#merge-trains).

- **Members.** On a scheduled tick, a candidate is an open `orch:active` Issue
  whose PR would get the `merge` action if it were neither behind nor
  conflicting: CI green on its own head, review complete, smoke PASS or
  not-applicable, not escalated, no merge session or active merge run, and no pending `asks`
  request. `no-progress` and `stopped` notices do not remove a candidate.
  Members merge in ascending Issue order.
- **Tick order.** A scheduled tick collects every Issue's facts and decisions
  first, then evaluates trains (build, CI, landing, cleanup), then executes the
  per-Issue actions. Only scheduled ticks build, land, or delete trains.
- **Member suppression.** While their train is current and not red, or landed,
  members get neither `merge` nor `base`; notices, escalation, and `finish`
  still run. A non-scheduled tick suppresses members of any listed train
  branch; the next scheduled tick settles the train.
- **One open train.** No train is built while a current train exists (red or
  not); landed trains never block a build. A candidate outside the open train
  takes the per-PR path; if that moves `main`, the open train goes stale.
- **Branch.** `orch/train/<main sha7>/<n1>-<n2>-…` is the only train state; the
  name carries the base and every member.
- **Current.** A train is current while `origin/main` equals its base, its
  first-parent chain is exactly one `--no-ff` merge per member back to the
  base, each merge's second parent equals that member's PR head, and every
  member is still a candidate. Otherwise it is stale and deleted. A train whose
  SHA equals `origin/main` or is an ancestor of it is landed — never stale —
  and is completed idempotently: close member Issues, start the merge run
  or adoption session, delete the branch last, after nothing is left to clean up or the session stops, and every member
  still listed with `orch:active` reads `merged_at`. A member whose facts failed
  on the tick leaves its train unclassified: no landing, no deletion. A landed
  train still suppresses `merge` for a member only while its PR head is the head
  the train landed; a drifted head resumes the per-PR path so `merged_at` can
  appear.
- **CI and landing.** CI runs on the train branch push. When every check on the
  train SHA succeeds, the runner fast-forwards `main` to the train (a plain
  push, never forced). A failed check — or no green CI 60 minutes after the
  train commit — leaves the red branch in place as the fact "this combination
  is red on this `main`", queues one `train-red` notice, and every member falls
  back to the per-PR path until a head or `main` change makes the train stale.
  There is no bisection and no automatic retry.
- **After landing** the [merge run](runner.md#merge-run) adopts `main` and cleans
  up every member; no run or merge agent starts for a landed member. When a step
  fails, or without `scripts/orch-merge-steps`, the runner starts an adoption session
  (`ses_orch_train_<train sha7>`, merge model) in the operator checkout. After a
  usage limit the next tick starts attempt `_k` on merge model k, while entries
  remain; the notice, branch deletion and completion check read the last attempt. Its
  prompt binds `MERGE_SHA` to the train SHA and lists every member PR, head,
  Issue, and worktree; it adopts `main` at the train SHA and cleans every
  member worktree by `merge-with-local-adoption`. It merges nothing.

## Orchestrator

Picks every ready Issue from the queue (no worker limit), starts their workers, and
handles escalations and runner notices about workers (see Worker supervision).
It does not watch normal transitions.

## Deliberately not handled

Proof that a worker did what it said; checking a reviewer's verdict; multi-source
review consensus; the runner judging whether a worker is looping; label sync as a second source of truth.

## Pilot acceptance

One real Issue completes through this flow, and these cases behave as stated:
worker dies after push (runner finds the PR, no duplicate work); runner fires
twice (nothing repeats); new head after review (old statuses ignored); review with
findings (fix applied, CI on the new head, then smoke; no extra review).
