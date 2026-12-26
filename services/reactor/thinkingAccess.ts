import { ObjectId } from 'mongodb';

/** Same single-conversation legacy policy as conversationReadScope, with missing
 * tenant fail-closed for settings endpoints (only unstamped legacy rows visible).
 */
function ownerScope(context: any, id: string, execution: boolean): Record<string, any> {
  if (typeof id !== 'string' || !/^[a-f0-9]{24}$/i.test(id)) throw new Error('Invalid conversation ID');
  const user = context?.user;
  if (!user || user.anon === true || user.isAnonymous === true || user.anonymous === true || context?.isAnonymous === true) throw new Error('Authentication required');
  const candidate = user._id ?? user.id;
  const hex = typeof candidate === 'string' ? candidate : candidate?.toHexString?.();
  if (typeof hex !== 'string' || !/^[a-f0-9]{24}$/i.test(hex) || !ObjectId.isValid(hex)) throw new Error('Authentication required');
  const key = context?.partner?.key;
  if (key != null && (typeof key !== 'string' || !key.trim())) throw new Error('Invalid tenant context');
  return { _id: id, user: hex,
    ...(key ? { $or: [{ clientKey: key }, { clientKey: null }] } : execution ? {} : { clientKey: null }),
  };
}

/** Settings remain strict without a tenant: only unstamped legacy records. */
export function thinkingOwnerScope(context: any, id: string): Record<string, any> {
  return ownerScope(context, id, false);
}
/** Authenticated CLI/MCP execution preserves the established owner-only policy
 * without a partner. When a partner exists, foreign stamped rows are excluded. */
export function thinkingExecutionScope(context: any, id: string): Record<string, any> {
  return ownerScope(context, id, true);
}
