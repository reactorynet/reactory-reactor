# Thinking turn operations and deployment cutover

## Safety invariants
A timestamp/heartbeat expiry is not proof that inference or an external tool action stopped. Never clear a lock solely because it is old. Do not retry a tool action to determine whether it completed. Recovery is an administrative incident operation, not an automatic timeout policy.

Two things *are* proof of death, and they gate every automatic path as well as the administrative
mutation (see "Automatic orphan recovery" below):

1. **A token this process minted and is no longer holding.** The descriptor names this worker
   instance and the token is no longer live here (the unlock write failed, or the turn ended
   without reaching it), so no turn of this process can hold it.
2. **A descriptor for this host whose `pid` no longer exists (ESRCH).** A remote host, a live or
   reused pid, an EPERM probe and a descriptor with no `pid`/`workerInstance` prove nothing.

A lock that cannot be proved dead is never cleared — not by the boot sweep, not by a send, not by
an interrupt, not by the mutation. Age is never consulted.

Settings endpoints require an authenticated owner and tenant match; a context without partner can only read unstamped legacy rows. Execution (CLI/MCP/ops) retains the existing authenticated owner-only policy when no partner is supplied. With a partner, execution rejects foreign stamped rows. Never fabricate a partner or impersonate an owner for recovery.

## Automatic orphan recovery

The durable `thinkingTurnLock` is released by the in-process `finally` of the turn that took it, so a
worker killed mid-turn leaves the descriptor behind with no owner and the conversation refuses every
send and every settings edit until someone runs the mutation below. After the 2026-12-28 incident
(`REACTORY-302016408/20261228/1920528857`) three paths clear such a lock themselves, all gated on the
same death proof and each clearing only the exact inspected descriptor (token + host + pid +
workerInstance) with `processing: false`:

1. **Boot sweep** — `sweepOrphanedThinkingTurns()`, run from `ReactorConversationService.onStartup`.
   It selects only `thinkingTurnLock.host == this host` and `workerInstance != this worker`, proves
   the recorded pid is gone (ESRCH), then CAS-clears. It never consults `acquiredAt`, is capped at
   500 descriptors, logs what it cleared at WARN, and never throws: a failed sweep must not take the
   server's boot down with it. A live or reused pid, another host and a malformed descriptor are
   skipped, not cleared.
2. **Owner-scoped self-heal on send and on settings edits** — `acquireThinkingTurn` (and
   `setThinkingPreference` / `setChatModelProvider`) inspect the descriptor when a write is refused
   and clear it when death is provable, then proceed. The scope is the caller's own owner + tenant
   scope, so this grants the conversation owner what the mutation restricts to ADMIN — over their
   own conversation only, and only behind the same ESRCH / local-release proof. Nothing is cleared
   for a lock that cannot be proved dead. The heal inspects that owner + tenant scope *without* the
   write's `thinkingTurnLock: null` guard (the guard matches only a null or absent lock, so an
   inspection carrying it could never see the descriptor that caused the refusal); the writes
   themselves keep the guard, so a live turn is never raced. Each self-heal logs at WARN with the
   conversation id, lock token, host, pid and the proof it acted on
   (`thinkingTurnLock.acquireThinkingTurn`, `thinkingPreferences.setThinkingPreference`,
   `[setChatModelProvider]`), so a recovered conversation is visible in the log rather than silent.
3. **Interrupt path** — `interruptToolExecution` releases a lock owned by this worker whose token is
   no longer live in this process (no active turn, and its release was attempted or never ran). It
   never releases a lock a running turn — including another worker's, in this process or elsewhere —
   still holds. The interrupt still does not clear a live turn's lock: the turn releases it in its
   `finally` once it observes the interrupt.

When the row says the lock is held by another worker that is not provably dead, the refusal is the
original `Conversation is busy or unavailable; wait for the active turn to finish`
(`CONVERSATION_TURN_BUSY`, surfaced as `CONVERSATION_PROCESSING` from `sendMessage`). When death *is*
proved but the clear did not land (the CAS lost to a concurrent writer), the refusal is
`CONVERSATION_LOCKED_ORPHANED` — recoverable, naming the lock token and pointing at
`ReactorRecoverThinkingTurn`. A retry re-runs the heal, so it is usually enough on its own.

What automation deliberately does **not** do: nothing clears a lock for a host it does not own, for a
live or reused pid, for an EPERM probe or for a descriptor with no pid/workerInstance. Those remain
the administrative procedure below (or the audited break-glass path for an unreachable namespace).

## Inspect a suspected stuck conversation
1. Record incident ID, conversation ID, affected owner/client, current release and last successful activity. Check streaming, tool and provider logs for ongoing work.
2. An ADMIN/SUPERADMIN who is also the conversation owner, using the original tenant context, can inspect the descriptor:
   ```graphql
   query Inspect($id: String!) {
     ReactorThinkingTurnLock(chatSessionId: $id) {
       token acquiredAt host pid workerInstance
     }
   }
   ```
   This is an exact-ID diagnostic, not an unrestricted listing. No conversation means not found; `null` means there is no durable lock. Other users' locks require the established authorized operations/database process, not this endpoint.
3. Operators with separately granted database read permission can inventory locks in the actual ReactorConversation collection, using an explicit client/owner scope and projection of only `_id`, `clientKey`, `user`, `thinkingTurnLock`, `processing`. Example filter: `{clientKey: <tenant>, user: ObjectId(<owner>), thinkingTurnLock: {$ne: null}}`. Confirm the collection name through the deployed Mongoose model; do not guess it. Avoid dumping history, credentials or raw provider payloads.

## Recover a verified orphan
1. Locate the owning host/pod/container and PID namespace from the descriptor plus scheduler/container inventory. Same hostname on a replacement container is NOT sufficient identity; verify worker instance and process ownership. Freeze incident handling to avoid concurrent operator actions.
2. If work is still live, wait or use the existing cancellation path and confirm it stopped. Do not force-clear a live worker's lock.
3. The boot sweep and the owner-scoped self-heal may already have cleared the lock (see "Automatic
   orphan recovery"). Confirm nothing is left before reaching for the mutation: `ReactorThinkingTurnLock`
   returning `null` means the work is done — do not "recover" a conversation that is no longer locked.
4. Route this mutation to the owning host/PID namespace, as the authorized owner/admin in the matching tenant:
   ```graphql
   mutation Recover($id: String!, $token: String!) {
     ReactorRecoverThinkingTurn(chatSessionId: $id, expectedToken: $token)
   }
   ```
   The server requires exact descriptor/token match and either ESRCH proof for that same-host PID or its own recorded completed operation whose unlock write failed. EPERM, live/reused PID, missing descriptor and remote host all refuse. `false` means the CAS no longer matched; re-inspect instead of blindly retrying. No TTL stealing.
5. Verify the descriptor is now null, processing is false, and no provider/tool operation remains active. Resume only with the existing originating snapshot; never replay a completed external side effect.
6. Record before/after descriptor, proof of process death/completion, approver/operator, mutation result and timestamps in the incident audit record. The API does not replace this operational audit.

### Pod eviction / owning namespace no longer exists
The normal mutation intentionally cannot prove death from an unrelated replica. Stop here and escalate to the platform/database incident owner. Use scheduler evidence to prove the specific pod/worker is terminated and prevent it from restarting/resuming (fence/quiesce it). Any database repair must follow the organization's separately authorized, audited break-glass procedure and compare the entire inspected owner/client/token/worker descriptor atomically. This PR does not grant a remote force-clear API. Preserve the active snapshot and tool-result records. Do not bypass ownership/tenant checks by changing context. Record database repair and verify no matching record is still active before reopening traffic.

## Mandatory pre-feature paused-turn cutover
Pre-feature paused turns have no `activeThinking.turnId`; the new version will not guess their original configuration or replay their actions. Do not deploy across those sessions silently.

1. Put new chat/automation intake into maintenance/drain mode for all replicas/workers, including CLI/MCP, scheduled workflows and delegated agents.
2. Inventory active turns, pending tool approvals and outstanding client-tool calls with the existing operational tooling. Identify pre-feature conversations without activeThinking snapshots. A false `processing` flag alone is not a drained system.
3. Finish or explicitly cancel/close pending work on the OLD version, recording any external tool effects. For unreachable clients or approvals that cannot complete, agree with the user to abandon the old turn and start a new conversation after cutover; retain history and do not resubmit old tool results.
4. Require zero active workers and zero resumable legacy pending turns before upgrade. If this cannot be achieved, delay deployment; rolling old/new workers together is not supported for these pending turns.
5. Back up relevant configuration/session state, deploy backend/schema first, verify startup seeding and lock diagnostics, then deploy client. Perform the documented staging CAS/multiworker and cross-stack canaries before reopening intake.
6. If a legacy result arrives after cutover, expect the specific missing-origin-snapshot refusal. Preserve the result for operator reconciliation; do not invent a snapshot. A new user turn is the supported recovery after verifying prior side effects.

## Registry startup ordering
Source verification: `models/index.ts:initializeReactorDataSource` awaits datasource initialization/schema preparation and then `seedAiProviders(false)`. Existing model edits are preserved. Startup seeding failure is logged. Registry read paths do not seed and now warn if DB-backed metadata is empty. Deployment owners must ensure startup initialization/seeding completes before chat readiness/traffic; no deployment manifest was changed or operational ordering claimed verified here. On an empty registry, inspect startup logs and use the authorized sync action, not repeated query calls.

## Generic request routing contract
`ReactorMessageProcessingService.processGenericRequest` deliberately uses `sendMessage` so access policy, persisted preferences and turn exclusion are not bypassed. Without `chatSessionId` it may create a conversation; callers should supply an existing session when persistence identity matters. Normalized success/error unions pass through unchanged; legacy raw responses are adapted once. This is tested with actual service method + mocked boundary, not live caller migration evidence.
