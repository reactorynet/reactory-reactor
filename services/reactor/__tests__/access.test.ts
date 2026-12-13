import { describe, it, expect } from '@jest/globals';
import { ObjectId } from 'mongodb';
import sift from 'sift';
import {
  isSignedIn,
  memberOrganizationIds,
  projectScopeFilter,
  requireAdministrator,
  requireMember,
  requireSignedIn,
} from '../access';

/**
 * Gates and the project tenant filter used by the reactor GraphQL resolvers.
 *
 * The filter is evaluated with `sift` (the matcher mongoose itself uses), so the
 * `$in: [id, null]` clauses are checked against Mongo semantics: `null` must
 * match a project with no `client` / `organization` field at all.
 */

const TENANT = new ObjectId('64b000000000000000000001');
const OTHER_TENANT = new ObjectId('64b000000000000000000002');
const ORG_A = new ObjectId('64c000000000000000000001');
const ORG_B = new ObjectId('64c000000000000000000002');

/** The anonymous user passport's `anonymous` strategy puts on `/graph` requests. */
const strategyAnon = () => ({
  id: -1,
  firstName: 'Guest',
  lastName: 'User',
  roles: ['ANON'],
  memberships: [] as any[],
  anon: true,
  hasRole: (_: string, role: string) => role === 'ANON',
});

/** The context provider's fallback anonymous user: `_id: null`, `hasRole` throws. */
const providerAnon = () => ({ id: 'anon', _id: null as any, roles: ['ANON'] });

const member = (memberships: any[] = [{ clientId: TENANT, roles: ['USER'] }]) => ({
  _id: new ObjectId(),
  email: 'member@example.com',
  memberships,
});

const contextFor = (user: any, roles: string[] = [], partner: any = { _id: TENANT }) => ({
  user,
  partner,
  hasRole: (role: string) => {
    if (user && user._id === null) throw new Error('Function not implemented.');
    return roles.includes(role);
  },
});

const projects = [
  { name: 'tenant-no-org', client: TENANT },
  { name: 'tenant-org-a', client: TENANT, organization: ORG_A },
  { name: 'tenant-org-b', client: TENANT, organization: ORG_B },
  { name: 'other-tenant', client: OTHER_TENANT },
  { name: 'other-tenant-org-a', client: OTHER_TENANT, organization: ORG_A },
  { name: 'legacy-unowned' },
  { name: 'legacy-null-client', client: null as any },
];

const visible = (filter: Record<string, any> | null): string[] =>
  projects.filter(filter ? sift(filter) : () => true).map((p) => p.name);

describe('isSignedIn / requireSignedIn', () => {
  it('rejects both anonymous user shapes and an empty context', () => {
    expect(isSignedIn(contextFor(strategyAnon()))).toBe(false);
    expect(isSignedIn(contextFor(providerAnon()))).toBe(false);
    expect(isSignedIn({})).toBe(false);
    expect(isSignedIn(undefined)).toBe(false);
    expect(() => requireSignedIn(contextFor(strategyAnon()), 'Op')).toThrow(/Authentication required for Op/);
  });

  it('accepts a user document with an _id', () => {
    expect(isSignedIn(contextFor(member()))).toBe(true);
  });
});

describe('requireMember', () => {
  it('refuses anonymous callers before checking roles, even when hasRole throws', () => {
    expect(() => requireMember(contextFor(providerAnon(), ['USER']), 'ReactorProjects')).toThrow(
      /Authentication required/,
    );
  });

  it('refuses a signed-in user with no role in the calling application', () => {
    expect(() => requireMember(contextFor(member(), []), 'ReactorProjects')).toThrow(/has no role/);
  });

  it.each(['USER', 'ADMIN', 'DEVELOPER', 'SUPERADMIN'])('accepts %s', (role) => {
    const user = member();
    expect(requireMember(contextFor(user, [role]), 'ReactorProjects')).toBe(user);
  });
});

describe('requireAdministrator', () => {
  it('refuses USER', () => {
    expect(() => requireAdministrator(contextFor(member(), ['USER']), 'ReactorIndexNodes')).toThrow(
      /administrative role/,
    );
  });

  it.each(['ADMIN', 'DEVELOPER', 'SUPERADMIN'])('accepts %s', (role) => {
    expect(() => requireAdministrator(contextFor(member(), [role]), 'ReactorIndexNodes')).not.toThrow();
  });
});

describe('memberOrganizationIds', () => {
  it('is null when a membership for the tenant is not pinned to an organization', () => {
    const user = member([
      { clientId: TENANT, organizationId: ORG_A, roles: ['USER'] },
      { clientId: TENANT, roles: ['USER'] },
    ]);
    expect(memberOrganizationIds(contextFor(user, ['USER']))).toBeNull();
  });

  it('lists the organizations of the tenant memberships only', () => {
    const user = member([
      { clientId: `${TENANT}`, organizationId: `${ORG_A}`, roles: ['USER'] },
      { clientId: OTHER_TENANT, organizationId: ORG_B, roles: ['USER'] },
    ]);
    const ids = memberOrganizationIds(contextFor(user, ['USER']));
    expect(ids?.map(String)).toEqual([`${ORG_A}`]);
  });

  it('reads populated client / organization documents too', () => {
    const user = member([{ client: { _id: TENANT }, organization: { _id: ORG_B }, roles: ['USER'] }]);
    expect(memberOrganizationIds(contextFor(user, ['USER']))?.map(String)).toEqual([`${ORG_B}`]);
  });
});

describe('projectScopeFilter', () => {
  it('matches nothing for an anonymous caller', () => {
    expect(visible(projectScopeFilter(contextFor(strategyAnon(), ['ANON'])))).toEqual([]);
  });

  it('matches nothing when the context has no partner', () => {
    expect(visible(projectScopeFilter(contextFor(member(), ['USER'], null)))).toEqual([]);
  });

  it('gives a tenant-wide USER their tenant plus unowned projects', () => {
    expect(visible(projectScopeFilter(contextFor(member(), ['USER'])))).toEqual([
      'tenant-no-org',
      'tenant-org-a',
      'tenant-org-b',
      'legacy-unowned',
      'legacy-null-client',
    ]);
  });

  it('limits a USER pinned to an organization to that organization and org-less projects', () => {
    const user = member([{ clientId: TENANT, organizationId: ORG_A, roles: ['USER'] }]);
    expect(visible(projectScopeFilter(contextFor(user, ['USER'])))).toEqual([
      'tenant-no-org',
      'tenant-org-a',
      'legacy-unowned',
      'legacy-null-client',
    ]);
  });

  it('lets ADMIN see every organization of the tenant, but not other tenants', () => {
    const user = member([{ clientId: TENANT, organizationId: ORG_A, roles: ['ADMIN'] }]);
    expect(visible(projectScopeFilter(contextFor(user, ['ADMIN'])))).toEqual([
      'tenant-no-org',
      'tenant-org-a',
      'tenant-org-b',
      'legacy-unowned',
      'legacy-null-client',
    ]);
  });

  it('does not restrict SUPERADMIN', () => {
    expect(projectScopeFilter(contextFor(member(), ['SUPERADMIN']))).toBeNull();
  });
});
