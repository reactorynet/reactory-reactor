/**
 * Access gates and tenant scoping for reactor's GraphQL surface.
 *
 * `/graph` authenticates with passport `['jwt', 'anonymous']`, so a request that
 * carries only a client key reaches every resolver with an anonymous user on the
 * context. Two anonymous shapes exist in the server: the passport strategy's
 * (`anon: true`, `id: -1`, no `_id`) and the context provider's fallback
 * (`id: 'anon'`, `_id: null`, a `hasRole` that throws). Neither carries an
 * `_id`, which is what `isSignedIn` keys on.
 *
 * There is no `@auth` directive in this module (`graphql/directives` is empty),
 * so the gate is code, as in `ReactorProgramme.ts`. Resolvers call one of the
 * `require*` functions as their first statement, before any service is touched.
 *
 * Project scoping is a Mongo filter built from the caller's tenant
 * (`context.partner`) and, for non-admins, the organizations their membership
 * for that tenant is pinned to. The service applies it only when a caller passes
 * it: background jobs (catalog, sync, linking) keep their system-wide view.
 */
import { ObjectId } from 'mongodb';
import { InsufficientPermissions } from '@reactory/server-core/exceptions';
import { ADMIN_ROLES, hasAdministrativeRole } from './identity';

/** Roles that make a signed-in user a member of the calling tenant. */
export const MEMBER_ROLES = ['USER', ...ADMIN_ROLES];

/** Roles that see every tenant's projects. */
export const PLATFORM_ROLES = ['SUPERADMIN'];

/** True when the context carries a real (non-anonymous) user document. */
export function isSignedIn(context: any): boolean {
  const user = context?.user;
  if (!user || user.anon === true) return false;
  const id = user._id;
  return id !== undefined && id !== null && `${id}` !== '';
}

/** `context.hasRole` guarded: the anonymous fallback user's `hasRole` throws. */
function contextHasRole(context: any, role: string): boolean {
  if (typeof context?.hasRole !== 'function') return false;
  try {
    return context.hasRole(role) === true;
  } catch {
    return false;
  }
}

export function hasAnyContextRole(context: any, roles: string[]): boolean {
  return roles.some((role) => contextHasRole(context, role));
}

/** Refuse anonymous callers. Returns the user. */
export function requireSignedIn(context: any, operation: string): any {
  if (!isSignedIn(context)) {
    throw new InsufficientPermissions(`Authentication required for ${operation}.`, { operation });
  }
  return context.user;
}

/** Refuse anonymous callers and users without a role in the calling tenant. */
export function requireMember(context: any, operation: string): any {
  const user = requireSignedIn(context, operation);
  if (!hasAnyContextRole(context, MEMBER_ROLES)) {
    throw new InsufficientPermissions(
      `User [${user._id}] has no role in this application and cannot use ${operation}.`,
      { operation, allowedRoles: MEMBER_ROLES },
    );
  }
  return user;
}

/** Refuse everyone but administrators (ADMIN, SUPERADMIN, DEVELOPER). */
export function requireAdministrator(context: any, operation: string): any {
  const user = requireSignedIn(context, operation);
  if (!hasAdministrativeRole(context)) {
    throw new InsufficientPermissions(
      `User [${user._id}] needs an administrative role to use ${operation}.`,
      { operation, allowedRoles: ADMIN_ROLES },
    );
  }
  return user;
}

/**
 * Lets a system account report project activity without being an administrator.
 * Give it to the account a pipeline or an incident tool signs in with.
 */
export const PROJECT_REPORTER_ROLE = 'PROJECT_REPORTER';

/** Refuse everyone who may not report deployments, incidents and the like. */
export function requireProjectReporter(context: any, operation: string): any {
  const user = requireSignedIn(context, operation);
  if (!hasAdministrativeRole(context) && !hasAnyContextRole(context, [PROJECT_REPORTER_ROLE])) {
    throw new InsufficientPermissions(
      `User [${user._id}] needs the ${PROJECT_REPORTER_ROLE} role or an administrative role to use ${operation}.`,
      { operation, allowedRoles: [PROJECT_REPORTER_ROLE, ...ADMIN_ROLES] },
    );
  }
  return user;
}

const asObjectId = (value: any): ObjectId | null => {
  if (value === undefined || value === null) return null;
  if (value instanceof ObjectId) return value;
  const raw = typeof value === 'object' && value._id !== undefined ? value._id : value;
  if (raw instanceof ObjectId) return raw;
  const text = `${raw}`;
  return ObjectId.isValid(text) && text.length === 24 ? new ObjectId(text) : null;
};

/**
 * Organizations the caller is limited to within the current tenant, or `null`
 * when a membership for the tenant is not pinned to an organization (the user
 * sees the whole tenant). An empty array means memberships exist only for other
 * tenants: such a user sees only projects with no organization.
 */
export function memberOrganizationIds(context: any): ObjectId[] | null {
  const partnerId = asObjectId(context?.partner);
  const memberships: any[] = Array.isArray(context?.user?.memberships) ? context.user.memberships : [];
  const forTenant = memberships.filter((membership) => {
    const clientId = asObjectId(membership?.clientId ?? membership?.client);
    return partnerId !== null && clientId !== null && clientId.equals(partnerId);
  });
  if (forTenant.length === 0) return [];
  const ids: ObjectId[] = [];
  for (const membership of forTenant) {
    const orgId = asObjectId(membership?.organizationId ?? membership?.organization);
    if (orgId === null) return null;
    if (!ids.some((existing) => existing.equals(orgId))) ids.push(orgId);
  }
  return ids;
}

/**
 * The Mongo filter that limits `reactor_projects` to what the caller may see.
 *
 *  - SUPERADMIN: `null`, no restriction.
 *  - every other member: projects of the calling tenant, plus projects with no
 *    `client` (records written before projects were stamped with a tenant);
 *  - non-admins whose membership is pinned to organizations: additionally only
 *    projects in those organizations or with no organization.
 *
 * Callers must have passed `requireMember` first. An anonymous context gets a
 * filter that matches nothing, so a missed gate cannot fall open.
 */
export function projectScopeFilter(context: any): Record<string, any> | null {
  const matchNothing = { _id: { $in: [] as unknown[] } };
  if (!isSignedIn(context)) return matchNothing;
  if (hasAnyContextRole(context, PLATFORM_ROLES)) return null;

  const partnerId = asObjectId(context?.partner);
  if (partnerId === null) return matchNothing;

  const clauses: Record<string, any>[] = [{ client: { $in: [partnerId, null] } }];
  if (!hasAdministrativeRole(context)) {
    const orgIds = memberOrganizationIds(context);
    if (orgIds !== null) clauses.push({ organization: { $in: [...orgIds, null] } });
  }
  return clauses.length === 1 ? clauses[0] : { $and: clauses };
}

/** The calling tenant's id, for stamping new project records. */
export function tenantClientId(context: any): ObjectId | null {
  return asObjectId(context?.partner);
}
