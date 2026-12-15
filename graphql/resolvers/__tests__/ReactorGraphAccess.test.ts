import { describe, it, expect, jest } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import { ObjectId } from 'mongodb';
import { parse, Kind } from 'graphql';
import mongoose from 'mongoose';

import ReactorSystemGraph from '../ReactorSystemGraph';
import ReactorPersonaResolver from '../ReactorPersona';
import ReactorGraphPerspectiveResolver from '../ReactorGraphPerspective';
import ReactorSystemPlatformResolver from '../Platform/ReactorSystem';
import ReactorProjectDataResolver from '../ReactorProjectData';

// Perspective resolvers query their model directly; fail fast instead of
// buffering for a connection this suite never opens.
mongoose.set('bufferCommands', false);

/**
 * Access to the reactor graph, project, perspective and persona operations.
 *
 * `/graph` runs passport `['jwt', 'anonymous']`, so a request with only a client
 * key reaches these resolvers with an anonymous user. This suite walks the
 * resolver maps (so a new operation is covered without editing the test) and
 * pins:
 *
 *  - every Query and Mutation refuses an anonymous caller before any service is
 *    resolved;
 *  - operations that act on every project or on source configuration refuse a
 *    plain USER;
 *  - a USER reaches every other operation (the GraphExplorer and project routes
 *    are USER routes);
 *  - project reads and edits pass the caller's tenant filter to the service.
 */

const TENANT = new ObjectId('64b000000000000000000001');

const platformRoot = (ReactorSystemPlatformResolver as any).prototype.resolver;

const ADMIN_ONLY = [
  ...Object.keys(platformRoot?.Mutation || {}),
  'ReactorSyncCatalogNodes',
  'ReactorIndexNodes',
  'ReactorLinkCrossProjectDeps',
  'ReactorExternalSources',
  'ReactorRegisterExternalSource',
  'ReactorRemoveExternalSource',
  'ReactorSyncExternalSources',
  'ReactorLinkTicketMentions',
  'ReactorReportProjectData',
];

type Root = { Query: Record<string, Function>; Mutation: Record<string, Function> };
const roots: Array<[string, Root]> = [
  ['ReactorSystemGraph', (ReactorSystemGraph as any).prototype.resolver],
  ['ReactorPersona', (ReactorPersonaResolver as any).prototype.resolver],
  ['ReactorGraphPerspective', (ReactorGraphPerspectiveResolver as any).prototype.resolver],
  ['ReactorSystemPlatform', platformRoot],
  ['ReactorProjectData', (ReactorProjectDataResolver as any).prototype.resolver],
];

/** Roots whose operations resolve a service as their first step after the gate. */
const SERVICE_BACKED = ['ReactorSystemGraph', 'ReactorPersona', 'ReactorProjectData'];

/**
 * Declared in queries.graphql with no resolver anywhere: the field resolves to
 * null, so there is nothing to gate. Remove it from here when it gets one.
 */
const DECLARED_WITHOUT_RESOLVER: string[] = [];

const operations: Array<[string, 'Query' | 'Mutation', Function, string]> = [];
for (const [rootName, root] of roots) {
  for (const kind of ['Query', 'Mutation'] as const) {
    for (const [name, fn] of Object.entries(root?.[kind] || {})) operations.push([name, kind, fn, rootName]);
  }
}

const anonymousUser = () => ({
  id: -1,
  roles: ['ANON'],
  memberships: [] as any[],
  anon: true,
  hasRole: (_: string, role: string) => role === 'ANON',
});

const signedIn = () => ({
  _id: new ObjectId(),
  email: 'member@example.com',
  memberships: [{ clientId: TENANT, roles: ['USER'] }],
});

const contextFor = (user: any, roles: string[], services: Record<string, any> = {}) => {
  const getService = jest.fn((id: string) => {
    if (services[id]) return services[id];
    throw new Error(`service ${id} was resolved`);
  });
  return {
    user,
    partner: { _id: TENANT, key: 'test-app' },
    hasRole: (role: string) => roles.includes(role),
    getService,
    warn: jest.fn(),
    error: jest.fn(),
    log: jest.fn(),
    info: jest.fn(),
  } as any;
};

/** Arguments that let each resolver get past argument handling to its first service call. */
const argsFor = (name: string): any => {
  switch (name) {
    case 'ReactorRegisterExternalSource':
      return { input: { nameSpace: 'ns', name: 'src', scheme: 'jira', sourceKey: 'K' } };
    case 'ReactorCreateNodeLink':
    case 'ReactorUpdateNodeLink':
      return { input: { from: 1, to: 2 } };
    case 'ReactorSaveGraphPerspective':
      return { perspective: { name: 'p' } };
    case 'ReactorRemoveExternalSource':
      return { idOrFqn: 'ns.src@1.0.0' };
    default:
      return { id: '64d000000000000000000001', ids: [], filter: {}, term: 'x', conversationId: 'c' };
  }
};

const call = async (fn: Function, name: string, context: any) => fn({}, argsFor(name), context);

describe('reactor graph access', () => {
  it('finds the operations it guards', () => {
    const names = operations.map(([name]) => name);
    expect(names).toEqual(expect.arrayContaining(['ReactorProjects', 'ReactorProject', 'ReactorPersonas']));
    expect(names).toEqual(expect.arrayContaining(ADMIN_ONLY));
    expect(operations.length).toBeGreaterThanOrEqual(70);
  });

  it('has a resolver for every Query and Mutation the graph schema files declare', () => {
    const dir = path.join(__dirname, '..', '..', 'schema', 'ReactorSystemGraph');
    const declared = new Set<string>();
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.graphql'))) {
      const doc = parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      for (const def of doc.definitions as any[]) {
        const isRoot =
          (def.kind === Kind.OBJECT_TYPE_EXTENSION || def.kind === Kind.OBJECT_TYPE_DEFINITION) &&
          (def.name.value === 'Query' || def.name.value === 'Mutation');
        if (isRoot) for (const field of def.fields || []) declared.add(field.name.value);
      }
    }
    const resolved = new Set(operations.map(([name]) => name));
    const unresolved = [...declared].filter(
      (name) => !resolved.has(name) && !DECLARED_WITHOUT_RESOLVER.includes(name),
    );
    // A declared operation without a resolver would also be without a gate.
    expect(unresolved).toEqual([]);
  });

  it.each(operations.map(([name, kind, fn]) => [`${kind}.${name}`, name, fn] as const))(
    '%s refuses an anonymous caller before resolving a service',
    async (_label, name, fn) => {
      const context = contextFor(anonymousUser(), ['ANON']);
      await expect(call(fn, name, context)).rejects.toThrow(/Authentication required/);
      expect(context.getService).not.toHaveBeenCalled();
    },
  );

  it.each(operations.map(([name, kind, fn]) => [`${kind}.${name}`, name, fn] as const))(
    '%s refuses a signed-in user with no role in the application',
    async (_label, name, fn) => {
      const context = contextFor(signedIn(), []);
      await expect(call(fn, name, context)).rejects.toThrow(/has no role|administrative role/);
      expect(context.getService).not.toHaveBeenCalled();
    },
  );

  it.each(ADMIN_ONLY)('%s refuses USER', async (name) => {
    const fn = operations.find(([n]) => n === name)![2];
    const context = contextFor(signedIn(), ['USER']);
    await expect(call(fn, name, context)).rejects.toThrow(/administrative role/);
    expect(context.getService).not.toHaveBeenCalled();
  });

  it.each(
    operations
      .filter(([name]) => !ADMIN_ONLY.includes(name))
      .map(([name, kind, fn, rootName]) => [`${kind}.${name}`, name, fn, rootName] as const),
  )('%s lets USER through its gate', async (_label, name, fn, rootName) => {
    const context = contextFor(signedIn(), ['USER']);
    // No services are registered and no database is connected: any error must
    // come from past the gate.
    try {
      await call(fn, name, context);
    } catch (err) {
      expect(String((err as Error).message)).not.toMatch(/Authentication required|has no role|administrative role/);
    }
    if (SERVICE_BACKED.includes(rootName)) expect(context.getService).toHaveBeenCalled();
  });
});

describe('reporting project activity', () => {
  const report = (roles: string[], project: any = { _id: '64d000000000000000000009' }) => {
    const ingest = jest.fn(async (..._args: any[]) => ({ created: 1 }) as any);
    const getProject = jest.fn(async (..._args: any[]) => project);
    const context = contextFor(signedIn(), roles, {
      'reactor.ReactorProjectService@1.0.0': { getProject },
      'reactor.ReactorProjectRecordService@1.0.0': { ingest },
    });
    const fn = (ReactorProjectDataResolver as any).prototype.resolver.Mutation.ReactorReportProjectData;
    return { run: () => fn({}, { project: 'p1', report: { source: 'ci' } }, context), ingest, getProject };
  };

  it('is open to a reporter account that is no administrator', async () => {
    const { run, ingest, getProject } = report(['PROJECT_REPORTER']);
    await expect(run()).resolves.toEqual({ created: 1 });
    expect(ingest).toHaveBeenCalledWith({ _id: '64d000000000000000000009' }, { source: 'ci' });
    // Looked up within the caller's tenant.
    expect(getProject.mock.calls[0][1]).not.toBeNull();
  });

  it('stores nothing for a project the caller cannot see', async () => {
    const { run, ingest } = report(['ADMIN'], null);
    await expect(run()).rejects.toThrow(/Project not found/);
    expect(ingest).not.toHaveBeenCalled();
  });
});

describe('project tenant scoping', () => {
  const resolver = (name: string) => operations.find(([n]) => n === name)![2];
  const projectService = () => ({
    getProjects: jest.fn(async (..._args: any[]) => ({ projects: [], paging: { total: 0, page: 1, pageSize: 10, hasNext: false } })),
    getProject: jest.fn(async (..._args: any[]) => null as any),
    updateProject: jest.fn(async (..._args: any[]) => ({ _id: "x" }) as any),
  });
  const userContext = (svc: any) =>
    contextFor(signedIn(), ['USER'], { 'reactor.ReactorProjectService@1.0.0': svc });

  const expectTenantScope = (scope: any) => {
    expect(scope).toEqual({ $and: [{ client: { $in: [TENANT, null] } }, { organization: { $in: [null] } }] });
  };

  it('ReactorProjects passes the caller tenant filter', async () => {
    const svc = projectService();
    const context = userContext(svc);
    context.user.memberships = [{ clientId: TENANT, organizationId: undefined, roles: ['USER'] }];
    await resolver('ReactorProjects')({}, { filter: { search: 'a' } }, context);
    expect(svc.getProjects).toHaveBeenCalledWith({ search: 'a' }, { client: { $in: [TENANT, null] } });
  });

  it('ReactorProject resolves through the tenant filter', async () => {
    const svc = projectService();
    const context = userContext(svc);
    context.user.memberships = []; // membership for another application only
    const result = await resolver('ReactorProject')({}, { id: 'reactor' }, context);
    expect(result).toBeNull();
    expect(svc.getProject).toHaveBeenCalledTimes(1);
    expect(svc.getProject.mock.calls[0][0]).toBe('reactor');
    expectTenantScope(svc.getProject.mock.calls[0][1]);
  });

  it('ReactorProjectByName resolves through the tenant filter', async () => {
    const svc = projectService();
    const context = userContext(svc);
    context.user.memberships = [];
    await resolver('ReactorProjectByName')({}, { name: 'reactor' }, context);
    expect(svc.getProjects.mock.calls[0][0]).toEqual({ comparitor: { name: 'reactor' } });
    expectTenantScope(svc.getProjects.mock.calls[0][1]);
  });

  it('ReactorProjectMetrics measures through the tenant filter', async () => {
    const svc: any = { getMetricsForProjects: jest.fn(async (..._args: any[]) => []) };
    const context = userContext(svc);
    context.user.memberships = [];
    const query = { projectIds: ['64d000000000000000000009'] };
    await resolver('ReactorProjectMetrics')({}, { projectMetricsQuery: query }, context);
    expect(svc.getMetricsForProjects.mock.calls[0][0]).toBe(query);
    expectTenantScope(svc.getMetricsForProjects.mock.calls[0][1]);
  });

  it('ReactorUpdateProject does not update a project outside the tenant', async () => {
    const svc = projectService();
    const result = await resolver('ReactorUpdateProject')({}, { projectId: 'p1', updates: { description: 'x' } }, userContext(svc));
    expect(result).toEqual(expect.objectContaining({ __typename: 'ReactorProjectUpdateFailure', error: 'Project not found' }));
    expect(svc.updateProject).not.toHaveBeenCalled();
  });

  it('ReactorUpdateProject updates a visible project by its id', async () => {
    const svc = projectService();
    svc.getProject.mockResolvedValueOnce({ _id: '64d000000000000000000009', name: 'p1' });
    svc.updateProject.mockResolvedValueOnce({ _id: '64d000000000000000000009' });
    const result = await resolver('ReactorUpdateProject')({}, { projectId: 'p1', updates: { description: 'x' } }, userContext(svc));
    expect(svc.updateProject).toHaveBeenCalledWith('64d000000000000000000009', { description: 'x' });
    expect(result).toEqual(expect.objectContaining({ __typename: 'ReactorProjectUpdateSuccess' }));
  });

  it('ReactorUpdateProjectDocumentation does not update a project outside the tenant', async () => {
    const svc = projectService();
    const result = await resolver('ReactorUpdateProjectDocumentation')(
      {},
      { projectId: 'p1', additionalDocumentation: [] },
      userContext(svc),
    );
    expect(result).toEqual(expect.objectContaining({ error: 'Project not found' }));
    expect(svc.updateProject).not.toHaveBeenCalled();
  });

  it('ReactorRegisterExternalSource stamps the caller tenant and refuses another tenant\'s FQN', async () => {
    const svc: any = {
      getProject: jest.fn(async (..._args: any[]) => null as any),
      registerExternalSource: jest.fn(async (input: any) => ({ _id: 'n', fqn: 'ns.src@1.0.0', ...input })),
      enqueueCatalog: jest.fn(async () => ({ jobId: 'j' })),
    };
    const admin = contextFor(signedIn(), ['ADMIN'], { 'reactor.ReactorProjectService@1.0.0': svc });
    const input = { nameSpace: 'ns', name: 'src', scheme: 'jira', sourceKey: 'K', sync: false };
    await resolver('ReactorRegisterExternalSource')({}, { input }, admin);
    expect(svc.registerExternalSource).toHaveBeenCalledWith(
      expect.objectContaining({ nameSpace: 'ns', name: 'src', client: TENANT }),
    );

    // Exists unscoped, not visible in scope: someone else's record.
    svc.getProject.mockImplementation(async (_fqn: string, scope?: any) => (scope ? null : { _id: 'other' }));
    svc.registerExternalSource.mockClear();
    await expect(resolver('ReactorRegisterExternalSource')({}, { input }, admin)).rejects.toThrow(
      /registered by another application/,
    );
    expect(svc.registerExternalSource).not.toHaveBeenCalled();
  });

  it('ReactorRemoveExternalSource refuses a source outside the tenant', async () => {
    const svc: any = { getProject: jest.fn(async () => null as any), removeExternalSource: jest.fn() };
    const admin = contextFor(signedIn(), ['ADMIN'], { 'reactor.ReactorProjectService@1.0.0': svc });
    await expect(resolver('ReactorRemoveExternalSource')({}, { idOrFqn: 'ns.src@1.0.0' }, admin)).rejects.toThrow(
      /External source not found/,
    );
    expect(svc.removeExternalSource).not.toHaveBeenCalled();
  });

  it('SUPERADMIN reads projects without a tenant filter', async () => {
    const svc = projectService();
    const context = contextFor(signedIn(), ['SUPERADMIN'], { 'reactor.ReactorProjectService@1.0.0': svc });
    await resolver('ReactorProjects')({}, { filter: {} }, context);
    expect(svc.getProjects).toHaveBeenCalledWith({}, null);
  });
});
