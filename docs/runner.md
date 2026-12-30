# Runner

The runner implements [the execution flow](flow.md). GitHub is workflow state;
worker backends own sessions and delivery (OpenCode V2 by default, Claude Code,
or Cursor Agent).
There is no runner state file.

## Requirements

- Node **24** (native TypeScript), `git`, authenticated `gh`, `opencode2`,
  Claude Code (`claude`, for Claude workers, the Opus PR reviewer, editor and
  lens), and the running Orca desktop/CLI.
  Cursor models (workers and reviewers) require `cursor-agent`. Claude and Cursor workers also require
  user systemd (`systemd-run`, `systemctl`, `journalctl`). Claude worker panes
  also require `jq`.
- A local operator checkout on `main` in the target repository's git worktree
  list. Run commands from a checkout of the target repository ([below](#target-repository-and-project-key)).
  Worker branches are `orch/<N>`.
- `ORCA_CLI_COMMAND`: the exact executable for the selected Orca installation.
  Never set it to bare `orca` (on Linux that may be the screen reader).
- `OPENCODE_DB`: the orch-owned V2 DB path, passed to panes explicitly.
- **Role models** live only in the per-project env file,
  `~/.config/orch/<project>.env` (for orch, `~/.config/orch/orch.env`); the runner
  template loads it with `EnvironmentFile=-%h/.config/orch/%i.env`. The `cli.ts`
  entrypoint always loads `~/.config/orch/orch.env` with `process.loadEnvFile`
  before dispatch, even for another project; a value already in the environment
  wins, and a missing `orch.env` is an error naming it. For manual commands
  outside the project's runner unit, load the project's env file into the shell
  first ([Commands](#commands)). This doc names
  the variables, never their values; there are no model defaults in code. An unset
  or empty variable fails the command that needs it with an error naming the
  variable, before any side effect: `tick` (including `--dry-run`) checks the
  tick variables at its start, plus a set `ORCH_ORCHESTRATOR_FALLBACK_MODEL`;
  `ORCH_REVIEW_THIRD_MODEL` is read only when a T3 spec review runs;
  `start` checks `ORCH_WORKER_T3_MODEL` for a T3 Issue and `ORCH_WORKER_MODEL` for
  T1 and T2 before any side effect. Values are `<providerID>/<modelID>[#<variant>]`; in an env
  file a value with `#<variant>` must be double-quoted
  (`ORCH_WORKER_MODEL="provider/model#high"`), because an unquoted `#` starts a
  comment and truncates the value. `loadOrchEnv` refuses such an `orch.env`, naming
  the key.
  **Family patterns.** A model ID may use one `*` for its version (for example
  `openai/gpt-*-sol#medium`, `cursor/gpt-*-sol-medium`,
  `commandcode/deepseek/deepseek-v*-flash#max` or `zai-coding-plan/glm-*#high`).
  The runner resolves a pattern when it launches a session or review run, from
  the provider's live list: `opencode2 models` for OpenCode providers and
  `cursor-agent --list-models` for `cursor/` (one line per model as
  `<id> - <name>`). A catalog command that does not finish within 30 seconds is
  killed and counts as an unreadable list. `*` matches only a dotted number
  (`\d+(\.\d+)*`), compared
  number by number (`6.10` is newer than `6.9`, and `6.1` newer than `6`); the
  highest version the CLI lists at launch wins. Variants such as `-fast` never
  match. There is no version list, cache, schedule or forced refresh in orch; a
  delay in the CLI's own catalog is accepted. An exact model ID launches
  unchanged and reads no list, and pins a version when a new one misbehaves. A
  tick that launches nothing reads no list: its start check validates only the
  form of the configured values. An unreadable list or no match fails naming the
  variable (or `--model`) and launches nothing for that role; for a reviewer it is
  a `review-outage` and the other reviewers of the round still run. Comments,
  records and notices about a launched run or switch show the resolved model,
  not the pattern. Patterns keep each role's present provider limits and are
  refused where a family alias or spelling cannot be matched: `anthropic/` keeps
  its exact IDs and the `opus`, `sonnet` and `haiku` aliases resolved by Claude
  Code, and `*` is refused there; comments and records show those aliases as they
  are, and a resumed Claude session passes the same alias again; `cursor/`
  patterns whose ID starts with `claude-` are refused because Cursor names Claude
  versions with dashes (`claude-opus-5-6-high`) and need an exact ID; `cursor/`
  patterns are refused in `ORCH_MERGE_MODELS` because merge agents stay V2. A
  Cursor family version written without a dot (such as `glm-5p3`) never matches
  `*`; use an exact ID for such a family.
  **Every `anthropic/` model runs through Claude Code on the subscription**
  (`claude -p --model <model> --effort <variant>`), never through OpenCode, which
  has no Anthropic key; every `cursor/` model runs through Cursor Agent; every
  other provider runs through OpenCode V2. This holds for workers, merge agents,
  and reviewers.
  - `ORCH_WORKER_MODEL`: the `start` model for T1 and T2 Issues; an exact ID or a
    family pattern.
  - `ORCH_WORKER_T3_MODEL`: the `start` model for T3 Issues; an exact ID or a
    family pattern. Unset fails a T3 `start` naming it, with no fallback to
    `ORCH_WORKER_MODEL`.
  - `ORCH_WORKER_FALLBACK_MODEL`: named in the `stopped` notice of a worker that
  - `ORCH_WORKER_FALLBACK_MODEL`: named in the `stopped` notice of a worker that
    failed on a usage limit, as configured in shell quotes without resolving it;
    the orchestrator relaunches with it and a `--reason`; `start` resolves it.
  - `ORCH_MERGE_MODELS`: comma-separated exact IDs or family patterns, tried in
    order for the merge agent and for the merge-train adoption session and
    resolved at each attempt launch; with [merge steps](#merge-run) they start
    only on a failed step. `cursor/` patterns are refused.
  - `ORCH_REVIEW_GPT_MODEL`: the GPT reviewer, and the model of its review session;
    an exact ID or a family pattern resolved at review launch.
  - `ORCH_REVIEW_FALLBACK_MODEL`: the GPT reviewer after a usage limit; an exact
    ID or a family pattern resolved when the fallback launches.
  - `ORCH_REVIEW_THIRD_MODEL`: the third T3 spec reviewer; an exact ID or a family
    pattern resolved at spec review launch; read only when a T3 spec review runs
    (the retired private T3 script used `opencode-go/deepseek-v4.1-flash#high`).
  - `ORCH_ORCHESTRATOR_FALLBACK_MODEL`: optional; a V2 exact model or pattern (not
    `anthropic/` or `cursor/`) the runner switches the orchestrator session to
    after a usage limit ([Architect wakes](#architect-wakes)). It is resolved just
    before that comparison; if resolution fails the session is not switched, the
    error names the variable, and the plain `orchestrator-failed` notice still
    goes out. Unset: no switch.
  The Claude Code Opus roles (architect, Opus PR reviewer, lens, editor) use
  `opus`, which no variable owns.
- `ORCH_ORCHESTRATOR_SESSION`: the exact orchestrator session name (V2 ID,
  Cursor first-user `orch-worker:` identity or Claude session name in the operator
  checkout on `main`).
  Notices queue there; the runner never answers a form or permission request.
- `ORCH_ORCHESTRATOR_MODEL` (operator value in the project's
  `~/.config/orch/<project>.env`; no orchestrator model literal lives in code).
  Every reader (`tick`, `say orchestrator`, `orchestrator-start`) applies one contract:
  - unset: V2 for `tick` and `say`; `orchestrator-start` fails and asks to set it;
  - `cursor/<model>`: Cursor Agent; a family pattern resolves at `orchestrator-start`.
    Cursor uses its saved `orch-worker-model:` on later prompts; changing the
    variable does not change an existing chat's model;
  - `anthropic/<model>[#effort]`: Claude Code, as for Anthropic workers: a stable
    Claude session named `ORCH_ORCHESTRATOR_SESSION` in the operator checkout on
    `main`, each prompt a Claude Code run resuming it. Only `orchestrator-start`
    seeds the model; `tick` and `say` never create the session, so a prompt to a
    Claude orchestrator without a transcript fails (`Missing orch-worker-model`).
    The transcript pins the model, as for Claude workers: changing the variable
    does not change an existing session. To change the orchestrator model, set a
    new `ORCH_ORCHESTRATOR_SESSION` and run `orchestrator-start`; `*` is refused;
  - any other `<provider>/<model>[#variant]` (a malformed value is a configuration
    error everywhere, `tick` included; a pattern is resolved only by
    `orchestrator-start` and its form is checked by every reader): V2 for `tick`,
    `say` and `orchestrator-start`. It sets the model only when `orchestrator-start`
    creates the session; an existing session keeps its own model, except for the
    usage-limit switch to `ORCH_ORCHESTRATOR_FALLBACK_MODEL`
    ([Architect wakes](#architect-wakes)); `tick` and `say` read no model list;
  - `orchestrator-chat` stays Cursor-only.
- `ORCH_ARCHITECT_TERMINAL`: the architect's Orca terminal for the project, in
  `~/.config/orch/<project>.env` (loaded by the runner template): a `term_*`
  handle, used as is, or `title:<exact pane title>`. Orca gives every pane a new
  handle after a reboot, so the `title:` form survives it. `scripts/runner/architect-terminal.ts`
  is the one resolver: it lists `"$ORCA_CLI_COMMAND" terminal list --json` and picks the single
  terminal whose `worktreePath` is the project checkout (the runner's working directory) and whose
  `title` equals the pane title. Only when the list has no match, it reads `"$ORCA_CLI_COMMAND"
  terminal show --terminal <handle> --json` for each terminal of the project checkout and matches
  `result.terminal.title`; a failed `show` counts as no match for that terminal. It errors naming
  the title when zero or several match and never reads terminals of other checkouts with `show`.
  `wakeArchitect` and `scripts/architect-weekly.sh` resolve the value through it; run `node scripts/runner/architect-terminal.ts`
  from the project checkout with the two variables set to print the handle. The
  machine-local runner-failed hook (`~/.local/state/orch/bin/runner-failed.sh`,
  untracked) is operator-owned and uses the resolver only once edited: in its
  `architect()` function send to
  `"$(cd "$HOME/Projects/$I" && node <orch checkout>/scripts/runner/architect-terminal.ts)"`
  instead of `"$ORCH_ARCHITECT_TERMINAL"`. Until then a `title:` value does not
  reach the architect from that hook; verify with a failing tick or by running the
  command above under the hook's environment.
- GitHub labels `orch:ready`, `orch:active`, `orch:escalated`, and `orch:merge-gate` must exist. Create
  each once with `gh label create <label>` if needed.
  The GitHub credential needs Issues/PR/comment/status writes, and `workflow`
  scope when publishing the required CI workflow.

## Target repository and project key

The runner drives the GitHub repository of the checkout it runs from: started
from the orch checkout it handles orch, started from a LeoPoker or AppliedIn
checkout it handles that repository's Issues and PRs. There is no config file
and no flag.

- **Identity.** `owner/name` comes from `git remote get-url origin` in the
  runner's working directory. Accepted forms are `https://github.com/<o>/<n>`
  and `git@github.com:<o>/<n>`, each with or without `.git`. Any other origin
  makes `tick`, `start`, `say` and `orchestrator-start` fail with a
  configuration error naming the origin URL. Every `repos/<o>/<n>/...` path, the
  PR head filter `<o>:orch/<N>`, and every prompt text naming the repository are
  built from it.
- **Project key.** `<key>` is the repository name lowercased with every
  character outside `[a-z0-9]` replaced by `_` (`orch`, `leopoker`,
  `appliedin`). Worker, merge and train session names are
  `ses_<key>_<N>[_k]`, `ses_<key>_<N>_merge_<sha7>` and `ses_<key>_train_<sha7>`;
  V2 message IDs are `msg_<key>_<N>_<kind>_<suffix>` and
  `msg_<key>_orchestrator_start`. V2 message and inbox IDs are global primary
  keys in the shared OpenCode database, so the key must be in every ID; a
  per-attempt prompt never reuses an ID in another session, so merge attempt
  k >= 2 for one head and a work prompt repeated to relaunched worker k >= 2
  append `_k` to the suffix. For `orch` every name and ID is byte-identical
  to the unkeyed form. Everywhere below, `ses_<key>_...` and `msg_<key>_...`
  are written in this form.
- **Key rule.** Projects run on one machine must have distinct keys, and no key
  may start with another key followed by `_`. Names such as `acme/Widget` and
  `other/Widget`, or `a-b` and `a_b`, share a key; keys `orch` (#2, attempt 3) and
  `orch_2` (#3) both produce `ses_<key>_2_3`. The runner does not
  enforce the rule.
- **Unchanged in every repository:** branch names `orch/<N>` and
  `orch/train/**`, labels `orch:*`, and the default branch, which must be
  `main`. All checks on a PR head are required.
- **orch-owned files use absolute paths**, resolved from the runner module
  location. The worker start prompt tells the worker to read the target
  repository's own `AGENTS.md` and `<orch root>/docs/flow.md`, and gives one
  notes rule: keep `/tmp/orch-<key>-<N>-notes.md` (facts with `file:line`,
  decisions, next step) as a regular file owned by the worker with mode `0600`,
  rejecting symlinks and verifying ownership and mode before each write or
  reread (if the path already exists without those properties, do not use it);
  update it before long reads, and after a compaction read it first and only the
  parts of sources it still needs. The file is outside the worktree, so it never
  reaches a commit and never blocks the cleanup. The smoke prompt names
  `<orch root>/docs/flow.md`; the orchestrator start prompt names
  `<orch root>/prompts/orchestrator.md` and gives absolute `start` and `say`
  commands that replace the relative commands in that file. The orchestrator
  terminal runs `<orch root>/scripts/runner/cli.ts orchestrator-chat` with the
  target checkout as its working directory.

Use the installed V2 API contract for integration details, without web access:

```sh
opencode2 api GET /openapi.json | jq '.paths["/api/session"].post'
```

Read-only GET probes can check response shapes. Keep session creation, prompting,
and deletion in fake-backed tests until a live smoke run is explicitly authorized.

## Commands

For a manual command in another project, first load that project's env file into
the shell from its checkout; its values win over `~/.config/orch/orch.env`, which
`cli.ts` still loads and requires to exist:

```sh
set -a
. ~/.config/orch/<project>.env
set +a
node <orch root>/scripts/runner/cli.ts orchestrator-start
```

```sh
node scripts/runner/cli.ts start 12
node scripts/runner/cli.ts start 12 --model <providerID>/<modelID>[#<variant>] --reason "<why the tier's model is not used and what the other model is for>"
node scripts/runner/cli.ts start 12 --model 'openai/gpt-*-sol#medium' --reason "<why the tier's model is not used and what the other model is for>"
node scripts/runner/cli.ts start 12 --model 'cursor/claude-opus-4-8[effort=high]' --reason "<why the tier's model is not used and what the other model is for>"
node scripts/runner/cli.ts say 12 "Continue with the Issue's specified option."
node scripts/runner/cli.ts say 12 --now "Commit and push the present state."
node scripts/runner/cli.ts tick --dry-run
node scripts/runner/cli.ts orchestrator-start
node scripts/runner/cli.ts say orchestrator "Read the current queue and report its status."
node scripts/runner/cli.ts orchestrator-chat
node scripts/runner/cli.ts bootstrap /path/to/target-checkout
node --test scripts/runner
```

`start <N> [--model <providerID>/<modelID>[#<variant>] --reason "<text>"]` admits an open Issue:
it creates the Orca worktree with `--no-parent` if absent (never inheriting the
calling terminal's worktree lineage; base and refusal per
[dependent Issues](flow.md#dependent-issues)), verifies
the exact `orch/<N>` branch, stops any active earlier worker (below),
creates the worker session, queues the Issue prompt,
opens a visible backend terminal (V2: `opencode2 --session <id>`), removes
`orch:escalated`, and adds `orch:active`. An existing worktree is reused.
Each explicit repeat creates
the next worker session (`ses_<key>_<N>`, then `ses_<key>_<N>_2`, etc.), so it also
recovers an interrupted start or resumes an escalated worker. It is not an
automatic restart command: the orchestrator decides whether to call it.
When the Issue's PR is open and non-draft and `decide` on the same facts as a tick
(with `orch:escalated` treated as cleared) returns READY with no pending worker request,
`start` instead re-adds `orch:active`, prints
`READY: the runner starts the merge on the next tick`, and starts no worker. For any other
stage it prints the stage (`#<N> <STAGE>[ with a pending worker ask]: not READY, starting a worker`)
and starts a worker as before.

Before it creates the new session, `start` stops every earlier worker session of
the Issue that is active, through that session's backend: V2 interrupt, then
cancel of its queued inbox messages; `systemctl --user stop` of the exact unit for
Claude and Cursor. It waits up to 60 seconds for each to read inactive. If one is
still active, `start` fails, names the session, and creates no new session.
Inactive sessions and merge, train, review and orchestrator sessions are not
touched. Uncommitted work stays in the worktree for the new worker.

Without `--model`, the model is `ORCH_WORKER_T3_MODEL` for a T3 Issue and
`ORCH_WORKER_MODEL` for T1 and T2. An explicit `--model` applies to both the first
start and relaunch; without `#variant`, no variant is sent. Each value may be an
exact ID or a family pattern ([Requirements](#requirements)); `start` resolves
the model before any side effect, and an unreadable list or no match fails naming
the variable or `--model`, creating no worktree, session or comment. A `--model`
that differs from the tier's model needs a nonempty `--reason` and fails before
any side effect with the correct form when it is missing or blank; a `--model`
equal to the tier's model needs no reason. With `--reason`, the tier's variable
is not resolved: the comment shows the resolved model used and the tier's value
as configured. Without `--reason`, the comparison uses resolved models and a tier
pattern that cannot be resolved is an error naming the tier's variable. An exact
ID reads no list; an exact `--model` with `--reason` reads no list even when the
tier's variable is a pattern. The runner records an explicit model choice as one Issue
comment with the model used, the tier's model, and the reason; the comment is a
record only and no transition reads it. The runner does not judge the reason text;
in a public repository it must hold no private data. If that comment POST fails
after the worker starts, `start` still reports the live worker and prints the
comment body with a direct `gh issue comment` recovery command. For V2,
after opening the pane, `start` (first start and relaunch) and `orchestrator-start`
wait for OpenCode 2.5.1 to reset the variant to `default` as the TUI attaches, then
re-apply the resolved model and variant with `session.switchModel` so they stay.
After a provider usage limit, the `stopped` notice carries the failure reason (a
failed V2 idle's `error.type`, such as `provider.chatgpt-limit`, or the Claude
transcript's `rate_limit` API error) and the command
`start <N> --model <shell-quoted ORCH_WORKER_FALLBACK_MODEL> --reason "<text>"`;
the notice launches nothing and shows the configured fallback in shell quotes
without reading a list, and `start` resolves it. The orchestrator
decides whether to run it. There is no model auto-detection or automatic relaunch. A Claude limit
that the runner waits out also names its reset time
([Claude usage limits](#claude-usage-limits)).

`orchestrator-start` requires `ORCH_ORCHESTRATOR_MODEL` (contract above; a family
pattern is resolved before any side effect) and a new
`ORCH_ORCHESTRATOR_SESSION`; it works for V2, Cursor and Claude Code. It always sends the start
message `msg_<key>_orchestrator_start` (read the orchestrator instructions, wait
for runner notices) and opens an Orca terminal titled `orch orchestrator` in the
operator checkout on `main`. Its identity is not a worker (`ses_<key>_<N>[_k]`).
There is one orchestrator per project: its session lives in the `main` worktree
of the working directory (that project's operator checkout), and the project's
`~/.config/orch/<project>.env` sets its session name and model. The operator sets
`ORCH_ORCHESTRATOR_MODEL` and the session name there, then runs this command. For
a non-orch project, `~/.config/orch/orch.env` must still exist because `cli.ts`
loads it, and the project's env file must be loaded into the shell first so its
values override `orch.env` ([Commands](#commands)).

- Cursor (`cursor/<model>`): refuses an existing chat, otherwise creates it; the
  pane runs `node scripts/runner/cli.ts orchestrator-chat`. Until the chat exists,
  notices fail with `No Cursor transcript` and retry. No history is migrated.
- Claude Code (`anthropic/<model>[#effort]`): refuses an existing session (a
  transcript or an active unit), otherwise runs the start message as the session's
  first Claude run. That prompt carries the `orch-worker-model:` pin line but not
  the worker `orch-ask:` instruction: nothing polls orchestrator `orch-ask` lines,
  which would stall silently; the orchestrator escalates through its prompt's
  channels. The pane is the Claude journal view.
- V2 (any other provider): creates the V2 session
  `ORCH_ORCHESTRATOR_SESSION` with that model in the operator checkout; the pane
  runs `opencode2 --session <id>`. It refuses an existing session, except a
  `not-started` one (see [Architect wakes](#architect-wakes)): then it skips
  creation and only sends the start message and opens the pane. This recovers a
  partial start and answers the `not-started` wake. The start message is
  idempotent by ID.

`bootstrap <target checkout>` installs orch's shared policy into another project.
It writes the part of orch `AGENTS.md` between `<!-- orch-policy:start -->` and
`<!-- orch-policy:end -->` between the same markers in `<target>/AGENTS.md`
(appended if the markers are absent, file created if absent; text outside the
markers is never changed) and copies each `.claude/skills/<name>/` to the target,
replacing only directories of those names. Relative Markdown links in both are
rewritten to orch-root paths (`~/...` when the root is under home, else absolute),
except links to orch `AGENTS.md`, which resolve to the target's own copy. A rerun
refreshes in place and is byte-identical when nothing changed. It refuses a target
that is not a directory or is the orch root, and a target `AGENTS.md` with a lone,
reversed, or duplicate marker, before writing anything. It does not commit.

`say orchestrator "<text>"` sends to `ORCH_ORCHESTRATOR_SESSION` through the
configured backend (V2 queues the message unless the model selects Cursor or
Claude Code). For Cursor and Claude Code, it waits for the same transient unit used
by the runner to stop, polling every 2 seconds for up to 10 minutes; a timeout
exits 1 without sending.

`orchestrator-chat` follows `journalctl --user -f -o cat -u orch-cursor-<chat id>`
on stdout and sends each non-empty stdin line with `say orchestrator`. On startup
it allows up to 2 minutes for Cursor to write the initial identifying transcript,
checking every 2 seconds; a timeout reports an error and exits. Each send
prints `sent` or an error on stderr and input continues. Ctrl-D ends input and
closes the journal follower after queued lines; Ctrl-C stops it and any pending
send immediately. It does not start an interactive Cursor agent.

To reopen a closed pane, use the project runner instance's environment (including
its PATH and variables from `~/.config/orch/<project>.env`, such as
`ORCH_ORCHESTRATOR_SESSION` and `ORCH_ORCHESTRATOR_MODEL`) and run:

```sh
orca terminal create --worktree path:<operator checkout> --title "orch orchestrator" --command "node <orch root>/scripts/runner/cli.ts orchestrator-chat"
```

### OpenCode V2 service

Before the first V2 call of a tick or command, the runner probes the registered
service directly at `GET /api/info` with the password from
`$XDG_STATE_HOME/opencode/service.json` (default
`~/.local/state/opencode/service.json`), checking the reported PID and version
against that registration. It never uses the `opencode2` client for the probe or
for any runner V2 call: the client starts or replaces a missing or hung service
as its own child, which dies with the oneshot tick. Runner V2 API calls and V2
review runs use a connect-only HTTP transport against the registered service, so
a successful probe cannot be followed by client-owned recovery. The probe keeps
asking for up to 60 seconds, so a slow service is not treated as hung; a service
that answers is never restarted.

If the probe still fails after 60 seconds, `tick --dry-run` fails naming
`opencode2-service` without stopping or restarting anything. An effectful tick
takes the host-local recovery lock
`$XDG_STATE_HOME/opencode/service-recovery.lock`, then rechecks health for up to
60 seconds inside that boundary before signaling or restarting, so overlapping
project ticks do not restart a service another tick already recovered. If it is
still unresponsive, the runner checks the registered PID against the port owner
(`ss -ltnp`) and the unit's `MainPID`. When the port is held by the registered
process outside `opencode2-service`, it sends that exact PID `SIGTERM` (and
`SIGKILL` if it still owns the port after 5 seconds), then runs `systemctl --user
restart opencode2-service` once. It waits up to 60 seconds for the probe to
answer; if it still does not, the tick fails naming `opencode2-service`. The
runner never starts a service process as a child of the tick.

### Claude Code workers

An `anthropic/<model>[#<effort>]` model selects Claude Code; `cursor/` selects
Cursor Agent; every other provider uses V2. Claude starts check `claude --version`
and `systemd-run --version` instead of `opencode2 --version`.
The executable is the `claude` resolved by the runner's
PATH, also used by Opus PR reviews, the editor and the lens. Merge agents remain V2.

Worker names share suffixes across all three backends: `ses_<key>_<N>`,
`ses_<key>_<N>_2`, etc. Each fresh process reads the full V2 session list and Cursor
transcript names, then probes Claude names from suffix 1 upward.
A Claude worker exists when its transcript
exists or its unit is active (including before its first transcript write).
Probing stops at the first name belonging to none of the backends; the highest suffix
from any backend wins, including V2 and Cursor names beyond that gap. `start` takes the
next suffix. No worker registry or runner state file is written.

The Claude UUID is UUIDv5 of the worker name in the fixed DNS namespace
`6ba7b810-9dad-11d1-80b4-00c04fd430c8`. Its transcript is
`~/.claude/projects/<encoded-worktree>/<uuid>.jsonl`, where every character of the
absolute worktree path outside `[A-Za-z0-9]` becomes `-`. The first user entry
contains `orch-worker-model: anthropic/<model>[#<effort>]`; later processes recover
the same model and effort from that entry. Creation time is the first user entry's
timestamp (not preceding metadata); idle time is the transcript mtime.

Each prompt launches a transient unit, without waiting for the worker to finish:

```sh
systemd-run --user --unit orch-claude-<uuid> --collect --expand-environment=no --setenv=PATH --working-directory <worktree> claude -p --resume <uuid> --model <model> --effort <effort> --permission-mode bypassPermissions "<text>"
```

The first prompt uses `--session-id` instead of `--resume` when the transcript is
absent; `--effort` is omitted when unspecified. `--collect` allows a failed run's
unit to be recreated; failure stays in the journal and the worker appears stopped.
`--expand-environment=no` preserves literal `$` expressions in prompt text.
`--setenv=PATH` passes the runner's PATH rather than the user manager's PATH.
An active unit is the only lock: ordinary prompts wait for a later tick, with no
queue, and systemd rejects a second launch with the same active unit name.

Every Claude prompt starts with `orch-msg: <message-id>`. Dedup reads exact first
lines of user entries; smoke-start history checks `msg_<key>_<N>_smoke_` IDs,
excluding `smoke_fix_`, across all worker suffixes just as V2 does.

Print mode has no forms. When it needs an answer, the worker ends its turn with
`orch-ask: <question>`. A line in the last assistant entry is one pending request
(its UUID is the request ID), but only while the unit is inactive. It emits an
`asks` notice and blocks ordinary prompts, including CI-done; a later user entry
ends the request. Mid-turn lines in an active unit do not count. A line with no real
question (empty, or `none`, `n/a`, `no`, `nothing`, `-`, case-insensitive, punctuation
trimmed) is ignored.

`say <N> "<text>"` sends to the latest worker through its backend with ID
`msg_<key>_<N>_say_<epoch-ms>`. For Claude and Cursor it fails while the unit is
active; retry after it stops. This is also how the orchestrator answers `orch-ask`
requests.

`say <N> --now "<text>"` reaches a worker in the middle of a turn. V2 gets
`delivery: 'steer'` (before the next model call, no interrupt; plain `say` queues
until the turn ends). For an active Claude or Cursor worker it stops that worker's
unit, waits up to 2 minutes for it to be inactive (on timeout it names the unit and
sends nothing), then resumes with the text; an inactive worker gets a plain `say`.
`say orchestrator` has no `--now`.

Claude runs with `--output-format stream-json --verbose`, so the journal carries
every step, not only the final answer. The visible Orca terminal runs
`journalctl --user -f -n all -o json --all -u orch-claude-<uuid>` piped through
`jq -nrR --unbuffered -f scripts/runner/claude-log.jq`: time-stamped, colored
lines per text, tool call, and tool result, with paths relative to the worktree;
systemd noise is hidden except a failed unit. Formatting is local and costs no
tokens. Raw events stay in the journal.
Interrupt a hung worker and send its next step with `say <N> --now`, or
explicitly relaunch with `start <N> --model anthropic/... --reason "<text>"`.
Never open interactive `claude --resume` on a worker: two processes must not
write one session.

### Cursor Agent workers

`start <N> --model cursor/<model> --reason "<text>"` selects Cursor. Use a model from
`cursor-agent --list-models`; quote IDs containing bracket parameters. A
`#<variant>` suffix is a usage error: Cursor parameters belong inside the model ID.
A `cursor/` family pattern resolves from `cursor-agent --list-models` at launch
and keeps the version spelling in the ID; use an exact ID for a family whose
version has no dot, such as `glm-5p3`, because `*` matches only dotted numbers.
Start checks `cursor-agent --version` and `systemd-run --version`. Cursor is used
for workers and reviewers; merge agents stay V2.

Start runs `cursor-agent create-chat` (no workspace option), which returns a bare
UUID. The first prompt starts with `orch-msg: <message-id>`, then
`orch-worker: ses_<key>_<N>[_k]`, then `orch-worker-model: cursor/<model>` and the
existing start text. Later processes recover identity and model from that first
user message in
`~/.cursor/projects/<encoded-worktree>/agent-transcripts/<chat-id>/<chat-id>.jsonl`.
Encoding drops the absolute path's leading `/` and replaces each `/`, `.`, and `_`
with `-`: `/tmp/orch-lens-probe/a.b_c` becomes `tmp-orch-lens-probe-a-b-c`.
A missing project directory means no chats. A transcript without a first-user
`orch-worker:` marker does not exist for discovery, so its suffix may be reused.
Two transcripts with the same worker marker make every operation on that worker
fail with both chat IDs named; the runner never chooses one. There is no store.

Every prompt (including orchestrator replies via `say`) uses the same transient
unit and does not wait for completion:

```sh
systemd-run --user --collect --unit orch-cursor-<chat-id> --expand-environment=no --setenv=PATH --working-directory <worktree> cursor-agent -p --resume <chat-id> --model <model> --force --trust --output-format text "<text>"
```

The unit's working directory determines the transcript project. `--collect`
permits another launch after failure; literal prompt text and PATH handling match
Claude. The active unit is the only lock: ordinary prompts wait for another tick;
`say <N> "<text>"` fails while active (`--now` stops the unit first). Never run a
concurrent interactive resume.
Dedup checks the exact `orch-msg:` first prompt line in user messages, after
Cursor's timestamp/`<user_query>` prefix (when present). Smoke history
counts `msg_<key>_<N>_smoke_` IDs but not `msg_<key>_<N>_smoke_fix_`, across suffixes.
Idle time is transcript mtime; creation time is file birth time, not an entry
timestamp. Pending requests are empty; the orchestrator reads a last-message
question as `asks` on a stopped notice.

The visible Orca terminal follows `journalctl --user -f -u orch-cursor-<chat-id>`.
Read the transcript for last messages. Interrupt and send the next step with
`say <N> --now`, or relaunch with
`start <N> --model cursor/<model> --reason "<text>"`.
Print-mode transcripts and `--resume` continuation were confirmed on
cursor-agent 2026.10.22. If an installed version stops supporting either, stop
and report it in the PR; do not add a store.

### Claude usage limits

A usage limit ends a Claude turn with a last assistant/user transcript entry that
has `isApiErrorMessage: true`, `error: "rate_limit"` and
`apiErrorParams.rate_limit_info.resetsAt` (epoch seconds). A session is
**waiting** while its unit is stopped, that entry is last, and now is before the
reset. The runner waits only for a reset at most 6 hours after the entry; a
longer one (a weekly limit) or an entry without `resetsAt` or a timestamp is
treated as any other failed turn. Nothing is stored: every tick reads the entry
again. This covers workers, the spec editor and lens, and the orchestrator, not
merge or train adoption sessions (`ORCH_MERGE_MODELS`) and not OpenCode V2 or
Cursor sessions.

The runner sends a waiting session nothing:

- spec editor and lens: no attempt 2 and no escalation;
- worker: a due CI, review, conflict or smoke prompt is held and derived again
  by a later tick. A held prompt is no action, so the `stopped` notice still goes
  out, with the reset time and the relaunch command;
- orchestrator: a notice is deferred as for a busy session, so it is not marked
  as delivered.

After the reset the first tick that evaluates the session (orchestrator: any
tick; spec unit: a scheduled tick; worker: a tick that refreshes its Issue from
GitHub) resumes the same session with one message,
`msg_<key>_<N>_resume_<entry uuid>` (`N` is 0 for the orchestrator), before any
other prompt. The ID gives each limited turn one resume, and a new limit is a new
wait. It starts a worker step for the [worker clocks](flow.md) and is not attempt
2 of a spec unit. A session that no longer needs work is not resumed; a worker is
resumed only in WORKING, FIXING or SMOKE, so one whose Issue is in CI, REVIEW,
HELD or READY gets the resume when the Issue returns to such a stage. A manual
`say` is not blocked.

A Claude PR or spec review whose transcript ends on such an entry posts nothing:
the runner prints the reason and the reset time, sends no `review-outage` notice,
and the next scheduled tick retries it.

### Tick

`tick --dry-run` collects facts and prints each refreshed Issue's stage, its one
proposed action, the queue/escalation notices it would send, and the total GitHub
REST calls. Train lines print the branch facts, the classification, the proposed
train name and members, and the landing or cleanup action it would take; a train
whose needed objects are not local prints `unverified` and proposes nothing for
it. No reviewer runs, so no `review-outage` can appear. It does not launch
agents, send prompts, post comments/statuses, edit labels or Issues, fetch refs,
or change a checkout; it may run `git ls-remote` and read objects that are
already local.
Errors remain failures. A non-refresh minute prints that no refresh is due; it
does not invent a cached stage.

An Issue-specific failure prints `#N error: ...`, leaves other Issues unblocked,
and makes the command exit nonzero after printing its total REST call count.
An active Cursor or Claude Code orchestrator instead prints
`#N deferred: orchestrator busy <notice id>` and skips that path's after-delivery
steps. A later idle tick retries; escalation keeps `orch:active`, and a deferred
train-adoption notice keeps the train branch. One notice is one prompt with one
`orch-msg:` line: later due notices defer while the first runs, without combining
or a queue file. Deferral alone exits 0; all other prompt errors remain failures.

### Architect wakes

On scheduled ticks (minute divisible by five), before the first V2 call, the
runner scans open `orch:escalated` Issues and wakes the architect on either of two
conditions, measured from the Issue's latest `labeled orch:escalated` event:

- **Asked:** an authorized `orch-escalation` comment is newer than that event (the
  orchestrator escalated a judgment question). The wake fires on this tick and sends
  `orch-notify #<N> escalated <event id> <age in hours>h`.
- **Stale:** no such comment, and the label is older than one hour (the orchestrator
  had its chance). The wake sends `orch-notify #<N> escalated-stale <event id> <age in hours>h`.

Both share one dedup marker. After Orca accepts the send, the runner posts
`orch-architect-wake <event id>` on the Issue, so one event wakes once. Only
`OWNER`, `MEMBER`, or `COLLABORATOR` comments count as an `orch-escalation` or dedup that
event; relabeling creates a new event. No state file is used. The scan still runs during a V2 outage.

**Blocking declined findings.** On a scheduled tick, an idle worker and an
unsettled blocking decline (declined P0/P1 or unreadable severity, missing
disposition after the one missing-lines prompt, or `fixed` without a new head
while idle) wakes the architect through the same terminal path with one line:
the PR, the basis comment id, each blocking finding as `<reviewer> <finding id>
<severity>` with its reason, and the reply format (`declines: accepted`,
`declines: fix`, or `declines: fix <reviewer> <finding id>, ...` in an
`orch-architect-decision` comment). The basis is the newest authorized
`orch-findings` comment of the round, or the newest review comment of the round
when there is none. The wake runs beside the Issue's ordinary action, not as
it: a failed send is reported as that Issue's tick error and the ordinary CI,
smoke or fix action still runs; the next scheduled tick retries. After Orca
accepts the send, the runner posts `orch-architect-wake <basis comment id>` on
the PR, so one basis wakes once. A failed send posts no marker. This is not an
escalation: no label changes, and the merge hold for a blocking decline sends
no orchestrator `held` notice. The runner reads the Issue's comments for an
architect decision only while a blocking decline is open. A status repair for
a settled declined review (`reviewers: []`) writes only the success status and
needs neither a clean worker checkout nor a diff.

**Long-running worker.** On a scheduled tick, for a worker that is active with no
pending request on an Issue that is neither escalated nor merged, the runner
measures two clocks ([flow](flow.md#stages)):

| Clock | Runs from | Wakes at | Once per |
| --- | --- | --- | --- |
| head | later of step start and HEAD commit time | 60, 120 minutes | head, step, threshold |
| step | step start | 120, 240 minutes | step, threshold |

**Step start** is the time of the newest delivered message whose ID is
`msg_<key>_<N>_…` except `say`: V2 message `time.created` (a prompt still in the
inbox is not delivered), Claude entry `timestamp`, Cursor the `<timestamp>` prefix
of the prompt with its `(UTC±H)` offset applied. When the prompt or its time cannot
be read, both clocks use the worker creation time and the wake prints step start as
`unknown`; a later `say` or the transcript mtime is never used.

Clocks due together send one wake; of several thresholds passed unsent only the
highest is sent. It is one line starting `orch-notify #<N> progress`: tier, stage,
worker session and model, both clocks, step start, uncommitted lines and last edit,
commits since step start, compactions since last commit, the other messages since
step start, open Issues that say `depends on #<N>`, and the commands (`say <N>
--now`; to relaunch, `start <N> --model <model> --reason "<text>"`). It
carries no worker text; an unreadable fact prints `unknown`. The compaction count
is the number of completed compactions after the later of the last commit and the
step start: V2 `compaction` messages with status `completed`, or Claude Code
`compact_boundary` transcript entries; Cursor or an unreadable source prints
`unknown`. It runs beside the Issue's action and any orchestrator notice.

After Orca accepts the send, the runner posts this marker on the Issue, holding IDs
and numbers only; `step:` is the prompt ID, or the worker session ID when step
start is unknown, and each clock line is present only when that clock was due:

```text
orch-progress-wake
head: <sha>
step: <message id>
head-clock: 60
step-clock: 120
```

The runner reads Issue comments for it only once a threshold has passed; only
authorized comments count. A failed send posts nothing. Delivery is at least once:
if the comment fails after an accepted send, the next scheduled tick sends the wake
again.

**Held Issue.** An open Issue with a [`hold` fence](issue-template.md), without
`orch:ready`, `orch:active` or `orch:escalated`, wakes the architect when it
names at least one `depends on #<M>` outside fenced blocks and none of those numbers is in the
scheduled tick's open-Issue list. The wake is one line:
`orch-notify #<N> held-released-deps <numbers>; held Issue #<N>: dependencies
closed, release it (delete the hold fence) or write in the fence why it still
waits; reason: <fence text, shortened to one line>`. The fence text is sent only
when the Issue author is an owner, member or collaborator; otherwise the reason
reads `read it in the Issue (untrusted author)`. After Orca accepts the send,
the runner posts this marker on the Issue, with the sorted dependency numbers:

```text
orch-held-wake
deps: 12 15
```

Only authorized comments count. A recorded set never wakes again; a changed set
wakes again. A failed send posts no marker and the next scheduled tick retries.
Delivery is at least once: if the comment fails after an accepted send, the next
scheduled tick sends the wake again.

**Resume.** Before either wake, the same scan checks for an authorized (`OWNER`, `MEMBER`,
`COLLABORATOR`) Issue or PR comment whose first line is `orch-architect-decision` or
`orch-merge-release`, newer than the latest `labeled orch:escalated` event. The latest such
comment resumes the Issue with no orchestrator action: if the Issue's latest worker has a
pending request, the runner queues it `orch-msg` `msg_<key>_<N>_decision_<comment id>` with
`Architect decision on your question (comment <id>):`, the comment body after its first line,
and `Resume.`; then it removes `orch:escalated` and adds `orch:active`. Nothing else is
posted and the decision's content is not parsed. A retry after a partial failure is
deduplicated by the message ID.

Each scheduled tick also reads one page of the orchestrator's idle messages
(`session.message.list`, `type=idle`, `order=desc`, `limit=100`). Every failed
idle created in the five-minute window ending at the tick's minute boundary
sends `orch-notify #0 orchestrator-failed <message id> <optional error>` (error
text limited to 200 characters). For 12:10 the window is [12:05, 12:10).
Adjacent scheduled ticks do not report the same failure. This dedup uses neither
a file nor a GitHub write: a failure is lost if its one matching tick does not
run, cannot read it, or cannot deliver it, or if it falls outside that one page.
For a Cursor or Claude Code orchestrator, the source is instead the user journal for
`orch-cursor-<chat id>` or `orch-claude-<session uuid>` (`journalctl --user -u <unit> --since @<window start>
--until @<window end> -o json`). Entries containing `Failed with result` wake the
architect with their journal timestamp as the failure ID, using the same
half-open window. This survives `--collect` unloading the failed unit; it does
not use `systemctl show`'s lost result. Wakes still go to the architect terminal.
`claude -p` exits 1 on an API error, so the journal also covers API errors,
crashes and signals, and one failed Claude run yields one wake. A Claude failure
whose last transcript entry at or before the journal record's time is a usage
limit the runner waits out ([Claude usage limits](#claude-usage-limits)) wakes
nobody; the runner prints it with the reset time. The usage-limit fallback below
stays V2-only: any other Anthropic limit is an ordinary `orchestrator-failed`.

A V2 failed idle that is a usage limit (see [Outputs and recovery](#outputs-and-recovery))
also moves the orchestrator. When
`ORCH_ORCHESTRATOR_FALLBACK_MODEL` is set, the runner resolves it just before
comparing it with the session's current model (provider and model ID; a variant
alone is the same model). If it names another model, the runner runs
`session.switchModel` to the resolved fallback with its variant,
then `say orchestrator` with one line naming the limit and asking it to redo the
pending runner notices, and appends `; switched to <resolved fallback>` to that
`orchestrator-failed` notice. Already on the fallback, or with the variable
unset, a limit is an ordinary `orchestrator-failed`. If resolving the fallback
fails, the session is not switched, the error names
`ORCH_ORCHESTRATOR_FALLBACK_MODEL`, and the plain `orchestrator-failed` notice is
still sent. The switch happens on the
one tick whose window holds the failed idle, and several limit failures in one
window switch and wake once (the later ones keep the plain notice). A failed
switch or wake is a `#0` error, and the notice names the fallback only once the
session is on it. The journal line is `#0 orchestrator usage limit <reason>;
switching <session> to <resolved fallback>`. Nothing switches back automatically.

Orchestrator health wakes (scheduled ticks only, configured backend only) are
checked on the same scan; `missing` runs before the failure scan. All are stateless time windows over facts the
backend returns; no marker, file or store is added, and a wake that repeats
means the restore has not happened yet. `next:` names the architect's action.

| Condition | Fact | Wakes when | Text |
| --- | --- | --- | --- |
| `missing` | no session/chat named `ORCH_ORCHESTRATOR_SESSION` (V2 `session.get` not found; Cursor `chat()` finds none; Claude Code has no transcript and no active unit; an ambiguous Cursor identity is a runner error, not `missing`) | the tick falls in minutes 0-4 of the hour, i.e. the :00 tick | `orch-notify #0 orchestrator-missing <session>; next: orchestrator-start` |
| `not-started` (V2 only) | no `msg_<key>_orchestrator_start` message, and the first user message is not a `say orchestrator` message | the session's `time.created` age is in `[5 + 60k, 10 + 60k)` minutes, k >= 0 | `orch-notify #0 orchestrator-not-started <session>; next: orchestrator-start` |
| `stale` (V2 only) | the session inbox holds a notice whose `time.created` is 15 minutes old or more, active session or not (a turn stuck retrying a usage limit counts) | the oldest inbox entry's age is in `[15 + 60k, 20 + 60k)` minutes | `orch-notify #0 orchestrator-stale <session> <oldest inbox entry id>; next: check the orch orchestrator pane` |

`missing` is evaluated first; while it holds, the tick skips the
`orchestrator-failed`, `not-started` and `stale` reads, and fails with an error
(a configuration fault). Its latency is up to one hour. `stale` keys on the oldest
inbox entry, so several queued notices wake once per hour per stuck episode. A
Cursor chat cannot exist without its first `orch-worker:` message, a Claude
session is created only by `orchestrator-start`, and Cursor and Claude `stale` are
not detected. A failed orchestrator turn (including a usage limit that
ends it, unless the runner waits it out) is already `orchestrator-failed`.

Both notices use `$ORCA_CLI_COMMAND terminal send --terminal
<resolved ORCH_ARCHITECT_TERMINAL> --enter --json --text "<text>"`. JSON `"ok": true`
means Orca accepted the input, **not** that the architect started a turn: the wake
is best-effort. An unset terminal or failed send uses the per-Issue failure path
(`#0` for orchestrator failures); other work continues and the tick exits 1.
No escalation marker is posted after a failed send, so the next scheduled tick
retries it. The `orch-runner-failed@%i.service` `OnFailure=` template logs tick
failures.
Dry-run prints due wakes marked `(dry-run)` but sends and posts nothing.

A non-scheduled tick with no `orch/<N>` worktree makes **zero V2 calls**,
including no `session.active` or `session.list`. Scheduled ticks retain V2 reads
for V2 orchestrator failures even when no worker worktree exists.

A BLOCKED smoke report escalates once: the Issue's authorized `orch-escalation`
comment records `smoke-report: <PR comment id>`. The runner adds `orch:escalated`
before posting that comment and removes `orch:active` last (the orchestrator
notice stays first). `runner start <N>` resumes in a new worker session, where
the unchanged smoke prompt ID can be sent again. A handled BLOCKED report still
counts as smoke started, but not as a failure; remaining reports decide the stage.

For effectful ticks use the same systemd unit as the timer, including on demand,
for the project instance (here `orch`):

```sh
systemctl --user start orch-runner@orch.service
journalctl --user -u orch-runner@orch.service -n 100 --no-pager
```

Direct `node <orch root>/scripts/runner/cli.ts tick` is the unit's entrypoint, not
a second concurrent scheduler. Run it manually only with that instance's timer
stopped and no active unit. systemd serializes timer and on-demand starts of the
**same** oneshot unit; reviewers finish inside that invocation. There is no
additional lock or lease.

## Scheduling

The runner is a systemd user template, instanced by the project checkout's
directory name under `~/Projects/<project>`. Create
`~/.config/systemd/user/orch-runner@.service`, replacing the example paths with
current native values. Use absolute executable paths in `PATH`/`ExecStart` as
needed; systemd does not load interactive shell dotfiles. Keep credentials out of
the unit; use the selected tools' normal authentication.

```ini
[Unit]
Description=orch runner tick (%i)
OnFailure=orch-runner-failed@%i.service

[Service]
Type=oneshot
WorkingDirectory=%h/Projects/%i
Environment=PATH=/absolute/path/to/tools:/usr/local/bin:/usr/bin:/bin
EnvironmentFile=-%h/.config/orch/%i.env
ExecStart=/absolute/path/to/node /absolute/path/to/orch/scripts/runner/cli.ts tick
TimeoutStartSec=infinity
```

The project's `~/.config/orch/<project>.env` is loaded as
`~/.config/orch/%i.env`; for orch it is `~/.config/orch/orch.env`. It holds that
project's `ORCH_ORCHESTRATOR_SESSION`, `ORCH_ARCHITECT_TERMINAL`,
`ORCH_ORCHESTRATOR_MODEL`, and `ORCA_CLI_COMMAND`, plus its role models
([Requirements](#requirements)). The leading `-` makes the file optional to
systemd; the runner still fails on an unset variable it needs.

Failure handling stays the template `orch-runner-failed@.service`, named per
instance by `OnFailure=orch-runner-failed@%i.service`; its existing operator hook
logs tick failures.

Create `~/.config/systemd/user/orch-runner@.timer`:

```ini
[Unit]
Description=Run orch every minute

[Timer]
OnCalendar=*-*-* *:*:00
AccuracySec=1s
Unit=orch-runner@%i.service

[Install]
WantedBy=timers.target
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now orch-runner@orch.timer
```

Each project enables its own timer instance; for example
`systemctl --user enable --now orch-runner@LeoPoker.timer` runs the runner in
`~/Projects/LeoPoker`.

Every minute reads local git and worker-backend facts for all local worker branches.
On minutes divisible by five it lists labelled Issues and refreshes their GitHub
facts.
Other minutes refresh only workers that became idle less than two minutes ago,
or have an unnoticed pending request (V2 form/permission or Claude `orch-ask`).
Notice IDs are checked in both the orchestrator's messages and inbox.
The latest worker suffix wins; old worker sessions are not supervised or restarted.

Before processing refreshed Issues on scheduled ticks, the runner counts open
Issues from the existing `orch:active` list, then lists open `orch:ready`
Issues ([orchestrator duty 1](../prompts/orchestrator.md#duties)). Ready
candidates exclude `orch:active` and `orch:escalated`.
The notice key carries the ready numbers and the active count, so a change in
either re-notifies. An individual Issue failure cannot block queue notification.
The ordinary first-page cost adds one REST call; there is no queue read on
non-scheduled ticks.

For three Issues with a PR, the ordinary first-page read cost is 18 per scheduled
tick (one Issue list, then PR discovery/detail, comments, checks, and statuses
per Issue, plus one escalated-Issue scan), or 108 in 30 minutes. Escalated Issues
add event and comment reads; any BLOCKED smoke report in
the PR history adds an Issue-comment read, even after a later FAIL. Pagination and new idle/question reasons
also add calls. Measure a live dry-run series using the printed counts; `gh api rate_limit`
before/after also works when other consumers are not using the shared token.

### Migrating orch

The existing single-project orch unit becomes the `orch` instance:

1. Merge `~/.config/orch/architect.env` into the existing
   `~/.config/orch/orch.env` rather than replacing it: append its
   `ORCH_ARCHITECT_TERMINAL` setting and preserve the existing role-model values.
   Also move the old unit's inline `ORCH_ORCHESTRATOR_SESSION`,
   `ORCH_ORCHESTRATOR_MODEL`, and `ORCA_CLI_COMMAND` settings into `orch.env`,
   keeping the current values.
2. Disable `orch-runner.timer` and enable `orch-runner@orch.timer`:

   ```sh
   systemctl --user disable --now orch-runner.timer
   systemctl --user enable --now orch-runner@orch.timer
   ```

### Weekly architect batch

Once a week each project's architect runs the weekly batch
([architect.md](../prompts/architect.md)). Install the template units
`~/.config/systemd/user/orch-architect-weekly@.service` and
`~/.config/systemd/user/orch-architect-weekly@.timer` like the runner units
(machine config, not tracked). The timer fires Monday 10:00 with
`Persistent=true`, so a missed run fires at the next boot.

```ini
[Unit]
Description=orch weekly architect batch (%i)

[Service]
Type=oneshot
Environment=PATH=/absolute/path/to/tools:/usr/local/bin:/usr/bin:/bin
ExecStart=/absolute/path/to/bash /absolute/path/to/orch/scripts/architect-weekly.sh %i
```

```ini
[Unit]
Description=Weekly orch architect batch

[Timer]
OnCalendar=Mon *-*-* 10:00:00
Persistent=true
Unit=orch-architect-weekly@%i.service

[Install]
WantedBy=timers.target
```

`scripts/architect-weekly.sh <instance>` creates `~/.local/state/orch/` if
missing, sources `~/.config/orch/<instance>.env` only if it exists (no fallback
to another instance's env file), and checks `ORCH_ARCHITECT_TERMINAL` and
`ORCA_CLI_COMMAND`. It resolves a `title:` terminal in `~/Projects/<instance>`
([Requirements](#requirements)). When either is unset, the terminal does not
resolve, or the `"$ORCA_CLI_COMMAND" terminal
send --terminal <resolved handle> --enter --json` send fails, it appends
one pipeline-log line (`<where>` = `architect-weekly`, project key = instance
lowercased with non-alphanumerics as `_`) and exits non-zero without retrying.
Otherwise it wakes the architect once with a batch prompt naming
`~/Projects/orch/prompts/architect.md`, section "Defect logs and weekly batch".

Enable the timer per instance. `LeoPoker` and `AppliedIn` need
`ORCA_CLI_COMMAND` in their env files before enabling their weekly timers:

```sh
systemctl --user daemon-reload
systemctl --user enable --now orch-architect-weekly@orch.timer
systemctl --user enable --now orch-architect-weekly@LeoPoker.timer
systemctl --user enable --now orch-architect-weekly@AppliedIn.timer
```

## Merge run

A project opts in to the scripted merge with one tracked executable on `main`,
`scripts/orch-merge-steps`. Without it the merge agent does the whole merge. The tick
reads it at the live `main` and fetches that commit when it is not local; a dry run
fetches nothing and prints `merge steps unverified` instead.
`merge-run.ts` owns the steps; `tick` only starts them:

- **Unit.** `orch-merge-<key>`, a transient user unit in the operator checkout that
  runs `cli.ts merge-run <N | train branch> <head>`. The fixed name allows one run per
  project. Its description names the Issue or train and is the only "in progress"
  fact. `PATH`, `ORCA_CLI_COMMAND`, `OPENCODE_DB` and every `ORCH_*` variable of the
  tick are passed by name. Journal: `journalctl --user -u orch-merge-<key>`.
- **Start.** Only on a scheduled tick, and only while no run and no merge or
  train-adoption agent of the project is active; otherwise the tick prints
  `merge run waits: ...`. An active run counts as the active merge session of its PR.
- **Steps.** Readiness (the tick's own decision on facts read again, and no worker in a
  turn); `pre-merge`; `main` and head read again; merge bound to the head; read-back;
  fast-forward of the operator checkout; `adopt`; then for the worktree: no active
  worker session, clean, no commit outside the landed head, panes closed, no process
  with its cwd inside, `cleanup`, `orca worktree rm`, and the local and remote branch
  deleted only at the landed head. The landed head is the second parent of the merge
  commit. Nothing is forced, reset, stashed or cleaned in the operator checkout or a
  worker worktree, and the fast-forward does not overwrite an ignored file. The merge
  commit message names the `main` that `pre-merge` checked (`Orch-pre-merge-main`), so
  a run that finds the PR merged makes the same first-parent check. A train member's PR
  head and branch are read again before `cleanup` and before each removal.
- **End without a merge.** A PR that is not ready, or a head or `main` that moved, is
  not a failure: the run ends and a later tick decides again.
- **Failed step.** The run starts the merge agent (for a train, the adoption agent)
  with the step, its error, the completed steps and the last 4 KB of output. Before the merge the
  prompt forbids merging until `pre-merge` passes for that head and the current `main`.
  After a usage limit of that agent the tick starts a run, and the next
  `ORCH_MERGE_MODELS` entry starts only if a step fails again. A session created
  without its prompt counts as no agent and is prompted by the next failure.
- **Resume.** Every step may be repeated. A merged PR whose Issue has `orch:active`
  gets another run while its worktree, or its local or remote branch at the landed
  head, exists, and a landed train also while the operator `main` lacks it; a branch that moved is preserved and named in the journal. When
  nothing is left, or the agent stopped without a next model, the label goes. A run
  that cannot start its agent exits nonzero in the unit journal, and a later tick
  starts it again.

`scripts/orch-merge-steps` belongs to the project. It runs in the operator checkout
with the environment of the run. When the operator has a local edit of the file, the
edit stays and the committed version runs from a temporary checkout:

| Call | When | Version |
| --- | --- | --- |
| `pre-merge <merge tree dir>` | before the merge; the directory is a temporary checkout of `main` merged with the exact head | the `main` it checks, never the PR |
| `adopt <old main sha> <new main sha>` | after the fast-forward; first parent and SHA of the merge commit, or base and SHA of the train | the merged `main` |
| `cleanup <worktree path>` | before the worktree is removed | the merged `main` |

Exit 0 means done. Any other exit, or no exit within 30 minutes, is a failed step.
Each call must tolerate being repeated, exit 0 for a call it does not need, and print
no secrets: its output goes to the journal and to the agent. Processes it leaves
behind end with the unit, so start services through their service manager.

## Merge trains

The runner implements [the merge-train flow](flow.md#merge-train). There is no
train state file: branch names are the state.

- **Train facts.** Every tick that refreshes any Issue first runs one
  `git ls-remote origin refs/heads/main 'refs/heads/orch/train/*'` (no REST
  call); the output, not remote-tracking refs, is the list of trains. Before
  classification a scheduled tick that lists any train branch runs one
  `git fetch origin main '+refs/heads/orch/train/*:refs/remotes/origin/orch/train/*'`.
  A glob refspec needs a destination; one that matches nothing still succeeds.
- **Classification** (scheduled ticks, in order): **landed** (train SHA equals
  `origin/main` or is an ancestor), **current** (then red when its CI is),
  otherwise **stale** — deleted. A member's facts failure leaves the train
  unclassified this tick: no landing, no deletion, members stay suppressed.
- **Suppression.** On scheduled ticks members of a current non-red or landed
  train get no `merge`/`base` action; on other ticks members of any listed
  train branch do not either. A failed train evaluation suppresses every listed
  train's members for that tick. A landed train holds a member only while its
  PR head is still the head the train landed; a drifted head resumes the per-PR
  path so `merged_at` can appear.
- **Branch.** `orch/train/<main sha7>/<n1>-<n2>-…`, members in ascending Issue
  order. Build fetches `origin main refs/heads/orch/<N>` per candidate, checks
  each fetched head against the REST PR head (mismatch drops the member), then
  merges each member with `git merge --no-ff --no-edit` in a temporary detached
  worktree at `origin/main`; a textual conflict aborts and drops that member.
  Fewer than two remaining members means no train. The temporary worktree is
  always removed.
- **CI.** `.github/workflows/ci.yml` runs on `push` to `orch/train/**`; there
  is no carrier PR. Green means every check run on the exact train SHA
  succeeds; no statuses are read for trains. No green CI 60 minutes after the
  train commit counts as red.
- **Landing.** `git push origin <train sha>:refs/heads/main`, a plain
  fast-forward, never forced. After any push failure the runner re-reads
  `origin/main` with `git ls-remote` (never push stderr): a main at or past the
  train means landed; a main different from the base deletes the train (the
  next scheduled tick rebuilds); anything else is a runner error and the train
  stays. Landed trains complete idempotently: close open member Issues, start the
  [merge run](#merge-run), or without merge steps
  `ses_<key>_train_<sha7>` (merge model) with the `merge-with-local-adoption`
  skill and an Orca terminal — re-prompting it if it exists but was never
  prompted, and after a usage limit starting attempt `_k` on merge model k while
  entries remain — and delete the branch only after the last attempt
  stops and every member still listed with `orch:active` reads `merged_at`.
  For a V2 adoption session, a stop with no recorded outcome for its last turn
  must hold on two consecutive eligible ticks before its `asks` or
  `train-adoption` notices, pane closes, or branch deletion; the first inactive
  tick records the last message ID in the session metadata (`orchStop`), bound to
  that tick (`orchStopTick`) and the observed service generation
  (`orchStopService`), and an active tick clears all three. If the marker, the
  previous eligible tick, or the service generation does not match, the read is
  treated as the first observation. A turn with a recorded outcome (`succeeded`,
  `failed` or `interrupted`) proceeds on the first inactive tick.
- **Push credential.** The landing push uses the credential helper configured
  for the operator checkout (`gh auth git-credential`). A train with a member
  that changes `.github/workflows/` needs the `workflow` scope on that
  credential; a missing scope is a runner error, not a fallback.
- **REST cost.** Per scheduled tick: one check-runs read per current train,
  plus one close per open landed member; no statuses read for trains.

## Panes

The runner closes the Orca panes of sessions that are finished or replaced
(`panes.ts`). Only the view closes; the session and its transcript stay.

A pane is found from live processes on this host, with no stored handle and no
title: an OpenCode binary with `--session <id>`, or a `journalctl` with
`-u <unit>` (Claude Code, Cursor), as whole argv elements, running as the
foreground job of its terminal, names the pane in `ORCA_TERMINAL_HANDLE`. No
other environment variable is read. A viewer that a person opened by hand on a
finished session matches too.

Every close first reads the session's activity. A pane closes only when the
session is absent from `session.active`, or its unit's `ActiveState` is
`inactive` or `failed`; a running or stopping session keeps it, and an
unreadable state closes nothing. Label removal waits for the last attempt by the
same test; train branch deletion also waits for the V2 stop confirmation above.

| When | Panes closed |
| --- | --- |
| `start`, after the new worker's pane opens | the Issue's earlier workers |
| next merge or train-adoption attempt opens its pane | the attempt it replaces |
| merged PR whose Issue still has `orch:active` (closed Issue, or the `finish` action) | every merge attempt for the merged head, once the last has stopped; until then, and while a [merge run](#merge-run) is due or active, `orch:active` stays |
| train finished, before its branch is deleted | every adoption attempt |

`tick --dry-run` prints `would close pane ...` and closes nothing. A missing
pane or a failed lookup or close prints one line, never fails `tick` or `start`,
is not retried, and does not keep `orch:active`.

## Outputs and recovery

Review and smoke formats are owned by [flow.md](flow.md#review). Reviewer runs
have read-only file tools, receive the exact Issue/PR/CI/comment context and
`git diff origin/main...<head>`, and must finish with `orch-review-complete`.
A PR or spec review run that returns without error, with non-empty text the parser
rejects, gets one follow-up in the same session with the same model and read-only
limits: restate the complete result in the required format, without reviewing
again. The first review input and this follow-up end with the same required
closing lines, one text for PR reviews and one for spec reviews. Only the reply
is parsed (V2: direct HTTP prompt, wait, and message read against the registered
service; Claude Code: `--session-id` on the first run, `--resume` on the
follow-up; Cursor Agent: `cursor-agent -p --mode ask --trust --model <model>
--output-format json` with the review input on stdin and `result` as the reply
text, then `--resume <session_id>` with the same `--mode ask` for the follow-up).
Cursor review
commands never pass `--force` or `--yolo`. A non-zero exit, `is_error: true`, or
output that is not that JSON is an execution error. There is no follow-up after
an execution error, a failed V2 turn such as a usage limit, or empty output. Failed execution, or a verdict still unusable after the follow-up
(including `NO_FINDINGS` when the first text has a `### F<n>` heading), is an
outage: no review comment is posted, and the next tick refreshing the Issue from
GitHub retries without consuming a round. Review comments bind the runner's SHA, not anything the reviewer printed. A lost status write is repaired from the
posted comment without rerunning the reviewer. The runner never resets a dirty
or wrong-head checkout. While the worker's turn is running, a due review waits:
no reviewer runs, nothing is posted, no round is used, the tick prints
`#<N> review waits: …` and succeeds, and a later tick derives the review again.
With the turn not running, the tick fails.

Each GPT review run reads `ORCH_REVIEW_GPT_MODEL` and resolves its family pattern
at review launch. A reviewer pattern that cannot be resolved (unreadable list or
no match) is a reviewer outage naming the variable, and the other reviewers of
the round still run. When the V2 review run fails
or returns unusable output (after any follow-up), the runner reads the review
session's last message; a failed V2 idle is a usage limit when its `error.type`
starts with `provider.` and contains `limit` or is `provider.quota`, or its
`error.type` starts with `provider.` and its error message contains `insufficient
credits` (case-insensitive). On a usage limit it reruns the same review in the
same tick with `ORCH_REVIEW_FALLBACK_MODEL` (a pattern resolves at that launch;
resolution failure is a reviewer outage naming the variable). Pull reviews rerun
on any configured fallback;
spec reviews do so when the fallback is `cursor/<model>`, otherwise keeping the
`skipped (gpt limit)` marker ([spec-review.md](spec-review.md)). The runner still
publishes the review comment and `orch-review/gpt` status under the `gpt` slot; the
first body line after `result:` is `model: <value>`, the resolved model actually
used. Any
other outage, or a failing fallback, is a reviewer outage as above.

A merge agent that stopped on a usage limit is replaced for the same head by the
next `ORCH_MERGE_MODELS` entry (session `ses_<key>_<N>_merge_<sha7>_<k>`, k >= 2);
with [merge steps](#merge-run) a run repeats the steps first;
a non-limit stop or the end of the list escalates. For a V2 merge session, a stop
with no recorded outcome for its last turn must hold on two consecutive eligible
ticks before it escalates or sends a notice: the first inactive tick records the
last message ID in the session metadata (`orchStop`), bound to that tick
(`orchStopTick`) and the observed service generation (`orchStopService`), and an
active tick clears all three. If the marker, the previous eligible tick, or the
service generation does not match, the read is treated as the first observation.
A turn with a recorded outcome (`succeeded`, `failed` or `interrupted`) proceeds
on the first inactive tick as before.

### Orchestrator notices

All notices queue into `ORCH_ORCHESTRATOR_SESSION` with delivery `queue`, ID
`msg_<key>_<N>_<kind>_<suffix>`, and text `orch-notify #<N> <kind> <suffix>` followed by
one facts line. An ID already in the session's messages or inbox is skipped; no
separate dedup store is used. Existing worker notices are `asks` (request ID),
`stopped` (idle timestamp; after 15 idle minutes one more, key
`<idle timestamp>_15`, with the idle time, also behind an already noticed `asks`;
none while a usage-limit reset is awaited), and `no-progress` (`<HEAD>_<step start ms>_<20-minute
period>`). `no-progress` counts from the later of the HEAD commit and the step start
([progress wake](#architect-wakes)), so a new runner prompt restarts its periods;
the first time-based notice comes at 40 minutes and says that an order is due;
from 60 it also says that an architect wake is due. A worker with at least 3 completed compactions after the later of the last
commit and the step start gets the same `no-progress` notice before 40 minutes,
keyed `<HEAD>_<step start ms>_0`, once per head and step start, and naming the
count; a commit or a new step resets the count, and later periods stay as above.
An unseen early notice drives an off-schedule refresh tick, so the third
compaction is sent before the 40-minute notice. V2 counts `compaction` messages
with status `completed` and Claude Code counts `compact_boundary` transcript
entries; Cursor or an unreadable source counts `unknown` and sends no early
notice. If the step-history read fails, the count stays `unknown`.

- `escalated`: key = full PR head SHA; facts = stage and escalation reason.
  Queued **before** the `orch-escalation` comment or either label change. Failure
  leaves labels unchanged, so a later GitHub refresh retries the escalation.
- `queue`: Issue number **0**; key = ready Issue numbers sorted ascending and
  joined by `-`, then `_a<open active count>` (for example `3-5_a1`). Facts list
  the ready numbers and titles, without those `start` would refuse over an open
  predecessor ([flow](flow.md#dependent-issues)). Computed only on scheduled ticks as above; the
  orchestrator decides admission. There is no separate `merged` notice.
- `review-outage`: emitted inside the review run for empty, truncated, or failed
  reviewer output or an unresolvable reviewer model pattern; key =
  `<reviewer>_<round>_<head sha7>`; facts = reviewer and
  error, or `unusable output`. Sent once per key, without changing review retry
  scheduling. There is no second reminder: the orchestrator inspects the cause
  and escalates when it will not clear by itself. Runner errors remain failures,
  not notices.
- `train-red`: Issue number **0**; key = train SHA7; facts = the failing checks
  or the no-green-CI line. Queued once per red train; members take the per-PR
  path. No bisection, no retry.
- `train-adoption`: Issue number **0**; key = train SHA7; facts = member
  worktrees left after the adoption session stopped. Queued once before the
  train branch is deleted.
- `asks` from a train adoption session (`ses_<key>_train_<sha7>`): Issue number
  **0**, one per unseen pending request, read on each scheduled tick while the
  session exists; without it a session blocked on a permission request would
  keep the branch undeleted and unnoticed forever.

Protocol comments are accepted only when GitHub reports the author association
as `OWNER`, `MEMBER`, or `COLLABORATOR`; missing or other associations are ignored.
This uses metadata already returned with comments, without extra REST calls.
An unsent findings/CI/smoke prompt takes precedence over a `stopped` notice;
pending questions still take priority. A valid same-PR PASS supersedes historical
BLOCKED smoke reports, while CI remains bound to the current head.

For a draft PR whose head CI has concluded (`success` or `failure`), an inactive
worker receives a CI-done prompt: the head and result, followed by "fix it, or mark
the PR ready when the Issue is done". Its ID is
`msg_<key>_<N>_cidone_<head sha>`, sent once per head (checked in messages and inbox).
It is not sent while CI is pending or the worker is active, and takes precedence
over a `stopped` notice on that tick. Pending questions still take priority.
The landed-predecessor prompt ([flow](flow.md#dependent-issues)) has ID
`msg_<key>_<N>_landed_<numbers joined by ->`, plus the worker attempt suffix, and
goes before the CI-done prompt.
Both this prompt and the non-draft CI-red prompt include up to 10 failure lines:
check run `name | conclusion | details_url` and commit status
`context | state | target_url`, using the existing CI reads.

The runner queues work with head-keyed message IDs and checks both messages and
inbox before sending. Pending questions take priority over work. Merge sessions
are `ses_<key>_<N>_merge_<sha7>` in the operator checkout. Existing active merge
sessions are left alone; inactive unmerged ones escalate rather than restart once
their stop is confirmed (or their last turn has a recorded outcome).
An escalation first queues its notice, posts the reason and next decision owner,
adds `orch:escalated`, then removes `orch:active`. Inspect the Issue and session,
resolve the cause, and let the orchestrator explicitly call `start <N>` when appropriate.

No merge, cleanup, timer installation, or operator-checkout adoption happens
merely by installing these files. The [merge run](#merge-run), or the merge agent it or
the tick started, owns adoption and cleanup.

Worker inability is not a runner-detected escalation. A worker asks or stops;
the runner sends the corresponding notice. The orchestrator decides whether to
remove `orch:active`, add `orch:escalated`, and post `orch-escalation`.
