import { ObjectId } from 'mongodb';
import os from 'os';
import Model from '../../models/ReactorChatState';
import { thinkingOwnerScope, thinkingExecutionScope } from './thinkingAccess';

const finishedTokens = new Set<string>();
const workerInstance = new ObjectId().toHexString();
export function thinkingLockDescriptor(token: string) {
  return { token, acquiredAt: new Date(), host: os.hostname(), pid: process.pid, workerInstance };
}

/** Durable CAS exclusion. Never steal based on elapsed time: that cannot prove a
 * worker stopped inference. Recovery below verifies same-host process death and
 * conditionally clears only the exact inspected token/worker descriptor.
 */
export async function acquireThinkingTurn(context: any, id: string) {
  const token = new ObjectId().toHexString();
  const filter = thinkingExecutionScope(context, id);
  const result = await Model.updateOne({ ...filter, thinkingTurnLock: null }, {
    $set: { thinkingTurnLock: thinkingLockDescriptor(token) },
  }).exec();
  if (!result.matchedCount) throw new Error('Conversation is busy or unavailable; wait for the active turn to finish');
  let released = false;
  return { token, release: async () => { if (!released) { await releaseThinkingTurn(context, id, token); released = true; } } };

}

/** Used for both existing and first-message-created conversation locks. */
export async function releaseThinkingTurn(context: any, id: string, token: string): Promise<void> {
  finishedTokens.add(token);
  await Model.updateOne({ ...thinkingExecutionScope(context, id), 'thinkingTurnLock.token': token }, { $unset: { thinkingTurnLock: '' } }).exec();
  finishedTokens.delete(token);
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
  const result = await Model.updateOne({ ...scope, 'thinkingTurnLock.token': expectedToken,
    'thinkingTurnLock.host': lock.host, 'thinkingTurnLock.pid': lock.pid, 'thinkingTurnLock.workerInstance': lock.workerInstance,
  }, { $unset: { thinkingTurnLock: '' }, $set: { processing: false } }).exec();
  if (result.matchedCount === 1) finishedTokens.delete(expectedToken);
  return result.matchedCount === 1;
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
