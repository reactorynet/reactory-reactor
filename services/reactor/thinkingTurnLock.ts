import { ObjectId } from 'mongodb';
import os from 'os';
import Model from '../../models/ReactorChatState';
import { thinkingOwnerScope, thinkingExecutionScope } from './thinkingAccess';

/**
 * Durable turn exclusion for a conversation.
 *
 * The lock is a descriptor written onto the conversation document by a CAS
 * (`thinkingTurnLock: null` → descriptor) and released by whoever holds it. It is
 * deliberately NOT a lease: a timestamp is not proof that inference or an external
 * tool action stopped, so no path here may clear a lock because it is old. What can
 * be proved is that the process that wrote the descriptor is gone:
 *
 *   - this process minted the token, is no longer tracking it as live, and its
 *     unlock write failed or never ran; or
 *   - the descriptor names this host and a pid that no longer exists (ESRCH).
 *
 * Everything else — a remote host, a live or reused pid, an EPERM probe, a
 * descriptor with no pid/workerInstance — is "cannot prove" and refuses. The same
 * proof gates admin recovery (`recoverOrphanThinkingTurn`), the boot sweep
 * (`sweepOrphanedThinkingTurns`) and the owner-scoped self-heal that runs when a
 * send finds the lock held (`acquireThinkingTurn`), so the weaker paths cannot
 * become a way around the stronger one.
 */

/** Tokens whose unlock write was attempted. Kept after a FAILED write, because that
 * is the "completed operation whose unlock write failed" case recovery may clear. */
const finishedTokens = new Set<string>();

/**
 * Tokens this process minted for a lock it holds (or is about to hold) and has not
 * released yet.
 *
 * `thinkingLockDescriptor` is only ever called for a lock this process is about to
 * own — `acquireThinkingTurn`'s CAS write and a brand-new conversation's initial
 * document — so membership is what separates "our own live turn" from "a lock this
 * process used and released". Without it, a pid that matches ours (this process)
 * would make `process.kill(pid, 0)` succeed and every own leaked lock would look
 * live forever.
 *
 * A failed acquire removes its token again. A descriptor minted for a conversation
 * document that was never written leaves an entry behind that never reaches the
 * database; that is bounded by failures, not by traffic, and the set is never pruned
 * — dropping a token a running turn still holds would make its lock look orphaned.
 */
const liveTokens = new Set<string>();

const workerInstance = new ObjectId().toHexString();

/** Codes carried by `ThinkingTurnLockError`. */
export const CONVERSATION_TURN_BUSY = 'CONVERSATION_TURN_BUSY';
export const CONVERSATION_LOCKED_ORPHANED = 'CONVERSATION_LOCKED_ORPHANED';

/** The refusal this module has always thrown for a held lock. Kept verbatim: the
 * client-facing copy for a genuinely live turn is unchanged. */
const BUSY_MESSAGE = 'Conversation is busy or unavailable; wait for the active turn to finish';
const BUSY_SUGGESTION = 'Another turn is still running on this conversation. Wait for it to finish, then try again.';
const ORPHANED_SUGGESTION =
  'The lock is re-checked and cleared on every send, so retry the message. If it is still refused, run ' +
  'ReactorRecoverThinkingTurn(chatSessionId, expectedToken) with the token in the error details.';

/**
 * Raised when the durable turn lock could not be taken.
 *
 * `CONVERSATION_TURN_BUSY` means the lock could belong to a live turn.
 * `CONVERSATION_LOCKED_ORPHANED` means the holder is provably gone but the lock is
 * still in place — a recoverable condition with an action, not "wait" (there is no
 * turn to wait for).
 */
export class ThinkingTurnLockError extends Error {
  readonly code: typeof CONVERSATION_TURN_BUSY | typeof CONVERSATION_LOCKED_ORPHANED;
  readonly recoverable = true;
  readonly chatSessionId: string;
  readonly lockToken?: string;
  readonly suggestion: string;
  readonly details?: Record<string, any>;

  constructor(args: {
    code: typeof CONVERSATION_TURN_BUSY | typeof CONVERSATION_LOCKED_ORPHANED;
    message: string;
    suggestion: string;
    chatSessionId: string;
    lockToken?: string;
    details?: Record<string, any>;
  }) {
    super(args.message);
    this.name = 'ThinkingTurnLockError';
    // Babel's class transform does not restore the prototype chain for Error
    // subclasses, which would make `instanceof` false across a transpiled boundary.
    Object.setPrototypeOf(this, ThinkingTurnLockError.prototype);
    this.code = args.code;
    this.chatSessionId = args.chatSessionId;
    this.lockToken = args.lockToken;
    this.suggestion = args.suggestion;
    this.details = args.details;
  }

  /** True when the lock belongs to a worker that is gone: retrying is the action. */
  get orphaned(): boolean {
    return this.code === CONVERSATION_LOCKED_ORPHANED;
  }
}

/** True for an error raised by this module, even across a transpiled boundary. */
export function isThinkingTurnLockError(error: any): error is ThinkingTurnLockError {
  return error instanceof ThinkingTurnLockError
    || (error?.name === 'ThinkingTurnLockError' && typeof error?.code === 'string');
}

/** Proof that the worker that wrote a descriptor is gone. */
export type OrphanProof = 'dead-worker' | 'released-locally';

export function thinkingLockDescriptor(token: string) {
  liveTokens.add(token);
  return { token, acquiredAt: new Date(), host: os.hostname(), pid: process.pid, workerInstance };
}

/**
 * Proof that `lock` cannot belong to live work, or null.
 *
 * Never consults `acquiredAt`: a fresh lock on a dead worker is an orphan and a
 * day-old lock on a live one is not. Never guesses: a remote host, a missing or
 * invalid pid/workerInstance, a live or reused pid and an EPERM probe all return
 * null.
 */
export function orphanProof(lock: any): OrphanProof | null {
  if (!lock || typeof lock !== 'object' || typeof lock.token !== 'string' || !lock.token) return null;

  if (lock.workerInstance === workerInstance) {
    // Our own descriptor: this process is the worker, so the only thing that can
    // say whether a turn still owns it is our own bookkeeping. A token we are no
    // longer tracking — or one whose release was attempted — is a lock no turn is
    // holding (a failed or skipped unlock write), so clearing it steals nothing.
    return !liveTokens.has(lock.token) || finishedTokens.has(lock.token) ? 'released-locally' : null;
  }

  // Another worker. Death is provable only from the host that wrote the descriptor.
  if (lock.host !== os.hostname()) return null;
  if (!Number.isSafeInteger(lock.pid) || lock.pid <= 0 || !lock.workerInstance) return null;
  try {
    process.kill(lock.pid, 0);
    // Alive, or the pid has been reused by an unrelated process: not proof of death.
    return null;
  } catch (error: any) {
    return error?.code === 'ESRCH' ? 'dead-worker' : null;
  }
}

/** Exact-descriptor filter so a concurrent re-acquire (a new token) is never stolen. */
function descriptorFilter(lock: any): Record<string, any> {
  const filter: Record<string, any> = { 'thinkingTurnLock.token': lock.token };
  if (typeof lock.host === 'string') filter['thinkingTurnLock.host'] = lock.host;
  if (Number.isSafeInteger(lock.pid)) filter['thinkingTurnLock.pid'] = lock.pid;
  if (typeof lock.workerInstance === 'string') filter['thinkingTurnLock.workerInstance'] = lock.workerInstance;
  return filter;
}

/** Conditional clear of exactly the inspected descriptor. Shared by every recovery
 * path, so they all clear with the same match. */
async function clearExactLock(scope: Record<string, any>, lock: any): Promise<boolean> {
  const result = await Model.updateOne(
    { ...scope, ...descriptorFilter(lock) },
    { $unset: { thinkingTurnLock: '' }, $set: { processing: false } },
  ).exec();
  if (result?.matchedCount !== 1) return false;
  finishedTokens.delete(lock.token);
  liveTokens.delete(lock.token);
  return true;
}

async function tryAcquireTurnLock(filter: Record<string, any>, token: string): Promise<boolean> {
  const result = await Model.updateOne({ ...filter, thinkingTurnLock: null }, {
    $set: { thinkingTurnLock: thinkingLockDescriptor(token) },
  }).exec();
  if (!result?.matchedCount) {
    // Nothing was written, so the token is not a lock of ours after all.
    liveTokens.delete(token);
    return false;
  }
  return true;
}

function turnLockHandle(context: any, id: string, token: string) {
  let released = false;
  return {
    token,
    release: async () => {
      if (!released) { await releaseThinkingTurn(context, id, token); released = true; }
    },
  };
}

interface OrphanHeal {
  /** The inspected descriptor is provably orphaned. */
  orphaned: boolean;
  /** ...and this call removed it. */
  cleared: boolean;
  lock?: any;
  proof?: OrphanProof;
}

/**
 * Best-effort WARN through whichever logger the caller's context offers. A self-heal
 * replaces an ADMIN incident operation, so it has to leave a trace; a context with no
 * logger (unit tests, CLI) records nothing.
 */
export function logLockEvent(
  context: any,
  level: 'warn' | 'info',
  message: string,
  meta: Record<string, any>,
  source = 'thinkingTurnLock',
): void {
  try {
    const log = context?.[level] ?? context?.log ?? context?.warn;
    if (typeof log === 'function') log.call(context, message, meta, source);
  } catch {
    // Logging must never turn a recovery into a failure.
  }
}

/**
 * Owner-scoped self-heal: read the descriptor for this conversation and clear it
 * when its death is provable on this host.
 *
 * The scope is the caller's own conversation scope, so a conversation the caller
 * does not own is never touched, and the write is the same exact-descriptor CAS an
 * administrator gets. When death cannot be proved nothing is written and the caller
 * refuses as it always has.
 */
export async function healOrphanedThinkingTurn(scope: Record<string, any>): Promise<OrphanHeal> {
  let lock: any;
  try {
    const row = await Model.findOne(scope, { thinkingTurnLock: 1 }).lean().exec();
    lock = row?.thinkingTurnLock;
  } catch {
    // An inspection that could not run is not evidence of anything: fall back to the
    // plain refusal.
    return { orphaned: false, cleared: false };
  }
  if (!lock || typeof lock.token !== 'string' || !lock.token) return { orphaned: false, cleared: false };
  const proof = orphanProof(lock);
  // The descriptor is reported even when it cannot be proved dead, so the refusal
  // can name the lock the client is waiting on (`ReactorThinkingTurnLock` token).
  if (!proof) return { orphaned: false, cleared: false, lock };
  const cleared = await clearExactLock(scope, lock);
  return { orphaned: true, cleared, lock, proof };
}

/** Durable CAS exclusion. Never steal based on elapsed time: that cannot prove a
 * worker stopped inference. When the lock is held, the holder is inspected and a
 * provably orphaned lock is cleared and logged at WARN before refusing, so a
 * conversation whose worker died mid-turn is usable again without an operator.
 */
export async function acquireThinkingTurn(context: any, id: string) {
  const filter = thinkingExecutionScope(context, id);
  let token = new ObjectId().toHexString();

  if (await tryAcquireTurnLock(filter, token)) return turnLockHandle(context, id, token);

  // The CAS matched nothing. Two different refusals hide behind the same write: a
  // live turn holding the lock, and a lock left behind by a worker that died while
  // it owned it. Only the second is recoverable here, and only with proof of death.
  const heal = await healOrphanedThinkingTurn(filter);
  if (heal.orphaned) {
    if (heal.cleared) {
      // The self-heal stands in for an ADMIN incident operation, so it must be
      // visible: which conversation, which descriptor, and on what proof it went.
      logLockEvent(context, 'warn', 'Cleared an orphaned thinking turn lock before acquiring the turn', {
        chatSessionId: id,
        lockToken: heal.lock?.token ?? null,
        host: heal.lock?.host ?? null,
        pid: heal.lock?.pid ?? null,
        proof: heal.proof,
      }, 'thinkingTurnLock.acquireThinkingTurn');
      token = new ObjectId().toHexString();
      if (await tryAcquireTurnLock(filter, token)) return turnLockHandle(context, id, token);
      throw orphanedError(id, heal.lock, 'the orphaned lock was cleared but the conversation could not be re-locked');
    }
    throw orphanedError(id, heal.lock, 'the orphaned lock changed while it was being cleared');
  }

  throw new ThinkingTurnLockError({
    code: CONVERSATION_TURN_BUSY,
    message: BUSY_MESSAGE,
    suggestion: BUSY_SUGGESTION,
    chatSessionId: id,
    lockToken: heal.lock?.token,
    details: heal.lock ? { host: heal.lock.host ?? null, pid: heal.lock.pid ?? null } : undefined,
  });
}

function orphanedError(id: string, lock: any, context: string): ThinkingTurnLockError {
  return new ThinkingTurnLockError({
    code: CONVERSATION_LOCKED_ORPHANED,
    message: `Conversation is locked by a previous turn whose worker is no longer running; ${context}.`,
    suggestion: ORPHANED_SUGGESTION,
    chatSessionId: id,
    lockToken: lock?.token,
    details: {
      host: lock?.host ?? null,
      pid: lock?.pid ?? null,
      workerInstance: lock?.workerInstance ?? null,
    },
  });
}

/** Used for both existing and first-message-created conversation locks. */
export async function releaseThinkingTurn(context: any, id: string, token: string): Promise<void> {
  finishedTokens.add(token);
  try {
    await Model.updateOne({ ...thinkingExecutionScope(context, id), 'thinkingTurnLock.token': token }, { $unset: { thinkingTurnLock: '' } }).exec();
  } finally {
    // The turn is over in this process either way; a failed write leaves the token
    // in `finishedTokens` so recovery may still clear the row.
    liveTokens.delete(token);
  }
  finishedTokens.delete(token);
}

/**
 * Release a durable lock this worker owns when no turn of this process is holding
 * it — the leak the interrupt path used to leave behind, where the lock survived
 * because the turn that took it never reached its `finally`.
 *
 * `lock` is the descriptor the caller inspected (the interrupt path reads it from
 * the document write that clears `processing`). Nothing is released unless the
 * descriptor is this worker's and its token is no longer live here, so a turn that
 * is still running (in this process, or on another worker) is never disturbed.
 */
export async function releaseLeakedThinkingTurn(
  context: any,
  id: string,
  lock: any,
): Promise<{ released: boolean; token?: string; proof?: OrphanProof }> {
  if (!lock || typeof lock.token !== 'string' || !lock.token) return { released: false };
  const proof = orphanProof(lock);
  if (proof !== 'released-locally') return { released: false, token: lock.token };
  const released = await clearExactLock(thinkingExecutionScope(context, id), lock);
  return { released, token: lock.token, proof };
}

export interface OrphanSweepResult {
  scanned: number;
  cleared: string[];
  skipped: Array<{ id: string; reason: string }>;
  failed: string[];
  truncated: boolean;
}

/** Upper bound on descriptors inspected per boot. Orphaned locks are rare; the cap
 * exists so a runaway query cannot turn boot into a collection scan. */
const SWEEP_LIMIT = 500;

/**
 * Boot sweep for locks orphaned by a worker that died mid-turn.
 *
 * The 2026-12-28 incident: a worker was killed between `interruptToolExecution`
 * clearing `processing` and the turn's `finally` clearing `thinkingTurnLock`. The
 * conversation then refused every send and every settings edit until an ADMIN ran
 * `ReactorRecoverThinkingTurn`. After a restart this process is the natural place
 * to notice — it is on the dead worker's host, and the pid is provably gone.
 *
 * Only descriptors this host wrote for ANOTHER worker instance are considered, and
 * each is cleared with the same exact-descriptor CAS an operator gets, only after
 * `orphanProof` proves the pid is gone (ESRCH). Never by age: `acquiredAt` is not
 * read here. A live or reused pid, another host and a malformed descriptor are
 * skipped, not cleared.
 */
export async function sweepOrphanedThinkingTurns(): Promise<OrphanSweepResult> {
  const host = os.hostname();
  const result: OrphanSweepResult = { scanned: 0, cleared: [], skipped: [], failed: [], truncated: false };

  const rows: any[] = await Model.find(
    { 'thinkingTurnLock.host': host, 'thinkingTurnLock.workerInstance': { $exists: true, $ne: workerInstance } },
    { thinkingTurnLock: 1 },
  ).limit(SWEEP_LIMIT).lean().exec();

  result.truncated = Array.isArray(rows) && rows.length >= SWEEP_LIMIT;

  for (const row of rows ?? []) {
    result.scanned += 1;
    const id = String(row?._id ?? '');
    const lock = row?.thinkingTurnLock;
    if (!lock || typeof lock.token !== 'string' || !lock.token) {
      result.skipped.push({ id, reason: 'missing descriptor' });
      continue;
    }
    if (orphanProof(lock) !== 'dead-worker') {
      result.skipped.push({ id, reason: 'owning pid still alive or death unprovable' });
      continue;
    }
    try {
      if (await clearExactLock({ _id: row._id }, lock)) result.cleared.push(id);
      else result.failed.push(id);
    } catch {
      result.failed.push(id);
    }
  }

  return result;
}

/** Administrative recovery, scoped to the authenticated owner's tenant. A remote
 * host, live/reused PID, missing descriptor or permission failure is NOT evidence
 * of death, so recovery refuses. Remote recovery must run on the owning host.
 */
export async function recoverOrphanThinkingTurn(context: any, id: string, expectedToken: string): Promise<boolean> {
  if (!context?.hasRole?.('ADMIN') && !context?.hasRole?.('SUPERADMIN')) throw new Error('Administrator role required for orphan recovery');
  const scope = thinkingOwnerScope(context, id);
  const row = await Model.findOne(scope, { thinkingTurnLock: 1 }).lean().exec();
  const lock: any = row?.thinkingTurnLock;
  if (!lock || lock.token !== expectedToken) throw new Error('Lock changed or conversation unavailable');
  if (lock.host !== os.hostname() || !Number.isSafeInteger(lock.pid) || lock.pid <= 0 || !lock.workerInstance) throw new Error('Cannot verify owning worker death on this host. Inspect ReactorThinkingTurnLock, route recovery to the owning host/PID namespace, and follow docs/thinking-effort/10-operations-runbook.md. Do not clear a lock by age.');
  const locallyFinished = lock.pid === process.pid && lock.workerInstance === workerInstance && finishedTokens.has(lock.token);
  if (!locallyFinished) {
    try {
      process.kill(lock.pid, 0);
      throw new Error('Owning process is still alive; recovery refused');
    } catch (error: any) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
  return clearExactLock(scope, { ...lock, token: expectedToken });
}

/** Admin diagnostic for an exact owned conversation; never lists other users or tenants. */
export async function getThinkingTurnLock(context: any, id: string) {
  if (!context?.hasRole?.('ADMIN') && !context?.hasRole?.('SUPERADMIN')) throw new Error('Administrator role required for lock diagnostics');
  const row = await Model.findOne(thinkingOwnerScope(context, id), { thinkingTurnLock: 1 }).lean().exec();
  if (!row) throw new Error('Conversation not found');
  const lock: any = row.thinkingTurnLock;
  if (!lock) return null;
  return { token: lock.token, acquiredAt: lock.acquiredAt ? new Date(lock.acquiredAt).toISOString() : null,
    host: lock.host ?? null, pid: lock.pid ?? null, workerInstance: lock.workerInstance ?? null };
}
