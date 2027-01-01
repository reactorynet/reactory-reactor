/**
 * Shared identity predicates for reactor's background/agent services.
 *
 * These live in one file because two features now need the SAME definition of
 * "administrative" and "the platform's system account", and a second spelling of
 * either would drift:
 *
 *  - `AgentContinuationService` uses them to authorise reading another user's
 *    continuations and to refuse a wait registered by the system account;
 *  - `WorkflowProgrammeService` uses them to authorise pause/resume/abort, which
 *    the design requires to name a PERSON in the audit trail.
 *
 * `AgentContinuationService` re-exports these names, so its public surface (and
 * every existing import of them) is unchanged.
 */

/**
 * Roles allowed to read another user's continuations / control a programme.
 *
 * Mirrors `graphql/resolvers/ReactorAIUsage.ts` deliberately: the platform has one
 * spelling of "administrative" and a second one here would drift.
 */
export const ADMIN_ROLES = ['ADMIN', 'SUPERADMIN', 'DEVELOPER'];

/**
 * Whether the context's role check answers yes for one of `ADMIN_ROLES`. On the
 * server that check reads the caller's memberships of the current client (and
 * platform roles on the user record); for a user without any memberships it
 * answers from the roles on the user record. The GraphQL doors of this module use
 * it (`access.ts`, the provider resolver). Programmes and continuations, which
 * act on other people's records in a client, use `administersClient` instead.
 */
export function hasAdministrativeRole(context: any): boolean {
  if (!context || typeof context.hasRole !== 'function') return false;
  try {
    return ADMIN_ROLES.some((role) => context.hasRole(role) === true);
  } catch {
    return false;
  }
}

/**
 * Whether the caller administers the client they act in: an enabled client-level
 * membership of that client carrying one of `ADMIN_ROLES`. Roles on the user
 * record do not count.
 */
export function administersClient(context: any): boolean {
  // Ids are read as the server reads them (`utils/partnerAuthority.ts`): a
  // populated reference is read by its `_id`.
  const membershipId = (value: any): string => String(value?._id ?? value ?? '');
  const clientId = membershipId(context?.partner?._id ?? context?.partner?.id).trim();
  const memberships = context?.user?.memberships;
  if (!clientId || !Array.isArray(memberships)) return false;
  return memberships.some((membership: any) =>
    membership
    && membership.enabled !== false
    && membershipId(membership.clientId) === clientId
    && !membership.organizationId
    && !membership.businessUnitId
    && Array.isArray(membership.roles)
    && membership.roles.some((role: unknown) => ADMIN_ROLES.includes(String(role))));
}

/** The client key the caller acts in, or '' when there is none. */
export function callerClientKey(context: any): string {
  return String(context?.partner?.key || '').trim();
}

/** Whether the caller acts in the client a record belongs to. A record without a client key matches nobody. */
export function inRecordClient(context: any, recordPartnerKey: unknown): boolean {
  const key = String(recordPartnerKey || '').trim();
  return key.length > 0 && key === callerClientKey(context);
}

/** True when the given user document is the platform's system account. */
export function isSystemIdentity(user: any): boolean {
  if (!user) return false;
  const systemEmail = String(process.env.SYSTEM_USER_EMAIL || '').trim().toLowerCase();
  const systemId = String(process.env.SYSTEM_USER_ID || '').trim();
  const email = String(user.email || '').trim().toLowerCase();
  const id = String(user._id || user.id || '').trim();
  if (systemEmail && email && email === systemEmail) return true;
  if (systemId && id && id === systemId) return true;
  return false;
}

/** Platform roles, read from the user record as the server reads them; never from a membership. */
export const PLATFORM_ROLES: readonly string[] = ['SYSADMIN', 'SYSTEM'];

function recordRoles(user: any): string[] {
  return Array.isArray(user?.roles) ? user.roles.filter((role: unknown) => typeof role === 'string') : [];
}

/** An id as the server reads one (`utils/partnerAuthority.ts`); a BSON ObjectId's `_id` is itself. */
function idOf(value: any): string {
  return String(value?._id ?? value ?? '').trim();
}

/**
 * The user of the context the server hands to a workflow run that carries no
 * identity: the workflow runtime's system context (`getSystemContext` in the
 * server's YAML runtime). Undefined when the runtime has none.
 */
function systemContextUserId(): string {
  try {
    // eslint-disable-next-line global-require, @typescript-eslint/no-var-requires
    const runtime = require('@reactory/server-modules/reactory-core/workflow/YamlFlow/execution/YamlFlowRuntime');
    const systemContext = typeof runtime?.getSystemContext === 'function' ? runtime.getSystemContext() : null;
    return idOf(systemContext?.user?._id ?? systemContext?.user?.id);
  } catch {
    return '';
  }
}

/**
 * True when the caller is the server's own system context: its user is the user
 * of the context the server hands to a workflow run without an identity.
 */
export function isServerSystemContext(context: any): boolean {
  const userId = idOf(context?.user?._id ?? context?.user?.id);
  const systemId = systemContextUserId();
  return userId.length > 0 && systemId.length > 0 && userId === systemId;
}

/**
 * Who may tick every programme: the server's system context (which a schedule
 * without `runAs` runs as), the configured system account, or a platform role
 * (`SYSADMIN`, `SYSTEM`) on the user record. Used for the tick only.
 */
export function mayTickEveryProgramme(context: any): boolean {
  const user = context?.user;
  if (!user) return false;
  return isServerSystemContext(context)
    || isSystemIdentity(user)
    || recordRoles(user).some((role) => PLATFORM_ROLES.includes(role));
}
