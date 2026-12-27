# Thinking turn operations and deployment cutover

## Safety invariants
A timestamp/heartbeat expiry is not proof that inference or an external tool action stopped. Never clear a lock solely because it is old. Do not retry a tool action to determine whether it completed. Recovery is an administrative incident operation, not an automatic timeout policy.

Settings endpoints require an authenticated owner and tenant match; a context without partner can only read unstamped legacy rows. Execution (CLI/MCP/ops) retains the existing authenticated owner-only policy when no partner is supplied. With a partner, execution rejects foreign stamped rows. Never fabricate a partner or impersonate an owner for recovery.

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
3. Route this mutation to the owning host/PID namespace, as the authorized owner/admin in the matching tenant:
   ```graphql
   mutation Recover($id: String!, $token: String!) {
     ReactorRecoverThinkingTurn(chatSessionId: $id, expectedToken: $token)
   }
   ```
   The server requires exact descriptor/token match and either ESRCH proof for that same-host PID or its own recorded completed operation whose unlock write failed. EPERM, live/reused PID, missing descriptor and remote host all refuse. `false` means the CAS no longer matched; re-inspect instead of blindly retrying. No TTL stealing.
4. Verify the descriptor is now null, processing is false, and no provider/tool operation remains active. Resume only with the existing originating snapshot; never replay a completed external side effect.
5. Record before/after descriptor, proof of process death/completion, approver/operator, mutation result and timestamps in the incident audit record. The API does not replace this operational audit.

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
