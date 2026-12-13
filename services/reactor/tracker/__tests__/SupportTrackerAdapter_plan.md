# SupportTrackerAdapter — test plan

Subject: `services/reactor/tracker/SupportTrackerAdapter.ts`
(`reactor.SupportTrackerAdapter@1.0.0`), the support implementation of the §12.1
tracker contract over `core.ReactorySupportWorkflowService@1.0.0`.

Spec §21.5: "a support tracker adapter can satisfy the same contract without Jira
dependencies". The support service is mocked; the adapter body runs for real.

| # | Behaviour |
|---|---|
| 1 | Exposes the five §12.1 methods; every method refuses a descriptor that is not `kind: support` or has no `ticketId` (`ticket_id_required`) |
| 2 | `addRunComment` → `addComment({ ticketId, comment: body })`; empty body refused; a `null` ticket is `ticket_not_found` |
| 3 | `transitionRun` maps `inProgress → in_progress` and `done → resolved` (passing a comment through); `inReview`, `blocked`, `reopened` are `{ ok: true, skipped: true }` with no service call; an unknown target is refused |
| 4 | `recordRunState` is a recorded no-op (`skipped: true`) |
| 5 | `resolveTaskAssignee` returns the ticket's `assignedTo` user id (not the email) and refuses an unassigned ticket with `identity_unresolved` |
| 6 | `completeRun` posts the summary as a comment only for `merged`, then notifies `ticket.resolved` (merged) or `ticket.comment.added` (blocked/failed); `awaiting_human` / `cancelled` raise no notification; an unknown outcome is refused |
| 7 | A throwing support service becomes `{ ok: false, error }`; an unavailable service is `support_service_unavailable` |
| 8 | Unresolved `${...}` values are treated as absent |
| 9 | The adapter imports nothing from reactory-atlassian |
