# Issue template

The Issue body is the worker's contract. Keep it to these sections, in this
order. Anything else belongs in acceptance criteria or nowhere.

````markdown
## Goal
<observable outcome, one or two sentences>

```complexity-tier
tier: T1 | T2 | T3
because: <named fact that answered yes; empty for T1>
```

## Decisions and non-goals
- <one line per decision or explicit non-goal>
- Expected effect: <observable outcome and where it shows>

## Scope
In: <files or directories the worker may change>
Out: <what must not change, if not obvious>

## Acceptance criteria
1. <testable statement>
2. ...

```smoke-test-plan
- action: <what the worker does, with entrypoint and environment> | expected: <observable result>
- action: ... | expected: ...
```
````

- **Expected effect** is an optional Decisions line, required for process
  changes (rules, prompts, pipeline steps, reviewers/lens): `<observable outcome
  and where it shows>`. The weekly batch uses it to judge the change from git
  and GitHub ([architect](../prompts/architect.md)).
- **Dependencies:** write `depends on #M` once per predecessor;
  `depends on #1 and #2` names only #1 ([flow](flow.md#dependent-issues)).
- **Hold:** a plain `depends on #M` already delays the start. Add a `hold` fence
  only when the spec must not go to review yet, because its content depends on a
  result of the predecessor. Keep the tier fence in place and delete the hold
  fence to release the Issue:

  ````
  ```hold
  reason: <what must be known or done before release>
  ```
  ````

  It needs a `depends on #M` line, or the runner never
  [wakes the architect](runner.md#architect-wakes). It acts only before
  `orch:ready`; free text such as "On hold" means nothing to the runner.
- **Smoke** scenarios describe executable behaviour; the worker runs them and
  publishes the report ([flow](flow.md#smoke)). For documentation, policy,
  prompt, or skill text only, the fence holds `not-applicable: true` and a
  one-line `reason: <text>` instead. Put entrypoint and environment inside the
  `action` text, not as separate lines.
- Smoke for runner changes runs `node scripts/runner/cli.ts tick --dry-run` from
  the PR checkout with the runner unit's environment ([runner](runner.md#commands)).
  A dry run writes nothing, so the live timer keeps running. Behaviour a dry run
  cannot reach is covered by fake-backed tests, not by throwaway Issues, stopped
  timers, or landings on `main`.
- **Post-merge and operator-gate steps** (backfills, migrations, release
  conditions) are exact copy-pasteable command lines with every flag. A PR that
  adds or changes a flag such a step needs updates that command in the Issue
  body in the same PR; PR review checks it.
- A check that no stale term remains is an acceptance criterion with the exact
  `rg` command and the expected empty result, not a smoke line.
- Tier rules: [tiering](tiering.md).
