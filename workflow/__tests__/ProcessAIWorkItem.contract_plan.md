# ProcessAIWorkItem — test plan

Subject: `workflow/ProcessAIWorkItem.yaml` (`reactor.ProcessAIWorkItem@1.0.0`), the
tracker-neutral child extracted from `core.ProcessAITicket@1.4.8`
(reactory-atlassian spec §6.3, §10, §12, §13.4a, §21.3, §21.5).

## Contract (`ProcessAIWorkItem.contract.test.ts`) — static, on the parsed YAML

| # | Assertion | Spec |
|---|---|---|
| C1 | Parses with `validateSchema: true`; id, version and filename agree with the `REACTOR_YAML_WORKFLOWS` entry and the PR footer | §6.1, §21.3 |
| C2 | Every `service_invoke` names a literal service and method (no `${`); services are only the tracker router and the programme service; router methods are the five §12.1 methods | §12.0 |
| C3 | No `invoke_workflow`, no `waitForCompletion: true` | §4.4, §21.3 |
| C4 | No support-service call, ticket load or ticket/workdir/taskType input; workItem/tracker/repository/human are required object inputs | §10 |
| C5 | Every tracker call passes `tracker: ${input.tracker}`; every comment has a §12.2 event and a unique dedupe key `${input.tracker.runId}:<event>:...`; transition targets are §12.1 targets | §12.1–§12.3 |
| C6 | `trackerRunClaimed` is a top-level `transitionRun inProgress` before `runClaimedGate`; the gate requires `ok === true`; `prepareWorktree` (the only worktree creator) is inside the gate's then-branch, first | §11.4 |
| C7 | All `user_activity` assignees are `${input.human.reactoryUserId}` | §14.2 |
| C8 | `resolveWorkdir` reads `input.repository.workdir`, fails closed, has no `process.cwd()` | brief |
| C9 | The three `reportPackageOutcome` paths keep their ids and gating | §13.4a |
| C10 | `completeRun` is called before each of the three aborting halts and once at the end | §12.1, §13.4a |
| C11 | No Jira field names outside the normalise steps and guard; no credential names | §21.5, §17 |
| C12 | Every `steps.<id>` reference and every `dependsOn` names a step that exists | integrity |

## Parity (`ProcessAIWorkItem.parity.test.ts`) — child vs parent

Proves "the new child preserves review provenance, engineer-commit recovery,
signed-commit checks, post-publication budgets and merge semantics" (§21.5) by
showing that code is the parent's own code:

- P1 the exact sets of removed and added step ids;
- P2 shared steps keep their relative order;
- P3 every shared `cli_command` script is byte-identical after the provenance rename
  (`core.ProcessAITicket` → `reactor.ProcessAIWorkItem`), except the three listed
  rewrites (guard, workdir, programme error text);
- P4 every shared condition expression is identical;
- P5 every other shared step's config (env, prompts, tasks, variables, logs, programme
  calls) is identical once the ticket→work-item renames are mapped back, except the
  listed prompt and env edits.

## Behaviour (`ProcessAIWorkItem.behaviour.test.ts`) — scripts executed for real

- `guardInputs`: accepts a valid Jira and a valid support input; refuses each bad
  input with a message, including a missing workdir run from inside a git repo (no
  cwd fallback), an email or Jira-accountId assignee, a `serviceId`, and a baseRef
  other than the remote default; accepts the remote default as baseRef.
- `resolveWorkdir`: refuses missing/relative/absent paths even when its own cwd is a
  repository; prints a valid path.
- the tracker outcome script: the §13.4a table, every MODE.
- `readTrackerMergeSha`: reads the merge commit with a fake `gh`; never calls `gh`
  for an unmerged run or without a worktree/repository directory.

## Regression (`ProcessAITicket.regression.test.ts`)

- `ProcessAITicket.yaml` sha256 is pinned; its registry entry stays
  `core/ProcessAITicket/1.4.8`. The existing ProcessAITicket suites run unchanged.
