# TDD plan — `WorkflowProgrammeService.chatNotification.test.ts`

Ticket: REACTORY-302016408/20270101/3523352939 — programme → chat notification (server).

## Behaviour under test

1. **The link.** `createProgramme` stores `chatSessionId` / `personaId`; a programme
   created outside a chat stores neither; look-alike values (`'  '`, `${token}`) are
   sanitised away rather than stored. The view a resolver returns never carries them.
2. **The push.** A package that reaches `succeeded` — by push report
   (`reportPackageOutcome`), by `gh` verification (`observePackages`, both the running
   and the disputed-failed path), or by an operator revive (`rearmPackage`) — emits
   ONE `notification` event on the launching session through
   `StreamingTransportManager.sendEventToSession`, carrying programme, package, merge
   evidence, programme state and `at`.
3. **Exactly once.** A repeated report, a repeated tick, and a direct second
   `notifyPackage(..., 'succeeded')` all produce no second event.
4. **Nothing to notify.** No `chatSessionId` → no event, while the Task and the
   communicator still fire. A throwing bridge, and a missing bridge, are logged and
   swallowed: the transition, the Task and the tick all still succeed.
5. **Unchanged channels.** The communicator payload and the Task are asserted with
   their existing shape, plus the new message body (programme, package, short SHA, PR
   URL, what is still open).

## Cases

| # | Case | Assertion |
|---|------|-----------|
| 1 | create stores both ids | `store.snapshot().chatSessionId` / `personaId` |
| 2 | create without a session | both `undefined` |
| 3 | create with blank / `${token}` ids | both `undefined` |
| 4 | push report + merge SHA | 1 event, full `data`, `succeededNotifiedAt` set |
| 5 | push report with nothing to merge | 1 event, no `prUrl`/`mergedSha` |
| 6 | `gh` merged, running package | 1 event, `programmeState: 'active'` (emitted before the settle), programme then `completed` |
| 7 | `gh` merged, disputed-failed package | 1 event |
| 8 | `rearmPackage` revive | 1 event, `succeededNotifiedAt` set |
| 9 | repeated report | 1 event total |
| 10 | three ticks + direct `notifyPackage` | 1 event total; second claim returns `none` |
| 11 | two packages succeed | one event each, in order |
| 12 | no session | no event; communicator + Task unchanged |
| 13 | linked programme, message body | subject/text name programme, package, short SHA, PR, open states |
| 14 | bridge throws | report succeeds, Task raised, warn logged |
| 15 | bridge throws during a tick | `errors: 0`, programme still `completed` |
| 16 | bridge missing | warn logged, no throw |
| 17 | factory surface | `StreamingEventType.NOTIFICATION === 'notification'`, payload shape |

## Fixtures

`InMemoryProgrammeStore` (honours the same predicate semantics as Mongo, including
`fieldAbsent`, which is what the `succeededNotifiedAt` claim depends on), a mocked Task
model, a fake communicator, and a fake transport manager resolved by FQN through the
context — the same lookup shape the production service uses.
