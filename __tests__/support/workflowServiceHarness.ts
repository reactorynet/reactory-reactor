/**
 * Callers, workflows and runs for tests that drive the host server's real
 * `core.ReactoryWorkflowService@1.0.0` and `core.WorkflowAccessService@1.0.0`.
 *
 * Only the workflow runner is replaced (the test file mocks its module and hands
 * `mockRunner()` to it): the registry, the start call and the run store answer
 * from plain data, so the service's own access checks, run rule and error
 * messages are the ones under test.
 */
import {
  WORKFLOW_ACCESS_SERVICE_ID,
  WorkflowAccessService,
} from '@reactory/server-modules/reactory-core/workflow/access/WorkflowAccessService';
import ReactoryWorkflowService from '@reactory/server-modules/reactory-core/services/Workflow/ReactoryWorkflowService';

export const WORKFLOW_SERVICE_ID = 'core.ReactoryWorkflowService@1.0.0';

export const CLIENT = { _id: 'c1c1c1c1c1c1c1c1c1c1c1c1', key: 'client-a' };
export const OTHER_CLIENT = { _id: 'c2c2c2c2c2c2c2c2c2c2c2c2', key: 'client-b' };

const membership = (roles: string[], clientId: string = CLIENT._id) => ({
  clientId,
  organizationId: null as string | null,
  businessUnitId: null as string | null,
  roles,
  enabled: true,
});

const user = (id: string, roles: string[], email: string, clientId: string = CLIENT._id) => ({
  _id: id,
  id,
  email,
  memberships: [membership(roles, clientId)],
});

/** A signed-in user with no other role. */
export const PLAIN_USER = user('a00000000000000000000001', ['USER'], 'plain@example.test');
/** A developer: may run the developer tools, holds no workflow administration role. */
export const DEVELOPER = user('a00000000000000000000003', ['USER', 'DEVELOPER'], 'dev@example.test');
/** Another signed-in user of the same client. */
export const OTHER_USER = user('a00000000000000000000006', ['USER'], 'other@example.test');
/** A workflow administrator of the client. */
export const WORKFLOW_ADMIN = user('a00000000000000000000002', ['USER', 'WORKFLOW_ADMIN'], 'wfadmin@example.test');

/** Everyone may see and start it (no access block: the platform default). */
export const OPEN_WORKFLOW = {
  nameSpace: 'reactor',
  name: 'OpenThing',
  version: '1.0.0',
  category: 'workflow',
  workflowType: 'YAML',
  props: { nameSpace: 'reactor', name: 'OpenThing', version: '1.0.0', steps: [{ id: 's', type: 'log', config: {} }] },
};

/** Role-locked to workflow administrators: a plain user may not even see it. */
export const LOCKED_WORKFLOW = {
  nameSpace: 'reactor',
  name: 'LockedThing',
  version: '1.0.0',
  category: 'workflow',
  workflowType: 'YAML',
  roles: ['ADMIN', 'WORKFLOW_ADMIN'],
  props: {
    nameSpace: 'reactor',
    name: 'LockedThing',
    version: '1.0.0',
    metadata: { security: { roles: ['ADMIN', 'WORKFLOW_ADMIN'] } },
    steps: [{ id: 's', type: 'log', config: {} }],
  },
};

/** Owned by a user of the other client and shared with everyone there: another client's workflow. */
export const OTHER_CLIENT_WORKFLOW = {
  nameSpace: 'user-a00000000000000000000009',
  name: 'TheirThing',
  version: '1.0.0',
  category: 'user',
  origin: 'user',
  ownerId: 'a00000000000000000000009',
  clientKey: OTHER_CLIENT.key,
  workflowType: 'YAML',
  access: { visibility: 'shared', users: [PLAIN_USER._id, DEVELOPER._id] },
  props: { nameSpace: 'user-a00000000000000000000009', name: 'TheirThing', version: '1.0.0', steps: [{ id: 's', type: 'log', config: {} }] },
};

export const workflowId = (w: { nameSpace: string; name: string; version: string }): string =>
  `${w.nameSpace}.${w.name}@${w.version}`;

/** A persisted run, stamped as the server stamps every start. */
export const run = (id: string, starter: { _id: string; email: string }, clientKey: string, definition: any = OPEN_WORKFLOW) => ({
  id,
  workflowDefinitionId: workflowId(definition),
  version: definition.version,
  status: 1,
  tenantId: clientKey,
  createTime: new Date('2026-12-31T10:00:00Z'),
  data: {
    __identity: { userId: starter._id, userEmail: starter.email, partnerKey: clientKey },
    inputs: { secret: 'value' },
  },
  executionPointers: [],
});

/** The runner surface the workflow service uses, answering from `registry` and `runs`. */
export function mockRunner(): any {
  return {
    registry: [] as any[],
    runs: [] as any[],
    initialize: jest.fn().mockResolvedValue(undefined),
    isInitialized: jest.fn().mockReturnValue(true),
    getRegisteredWorkflows: jest.fn(),
    getWorkflowByName: jest.fn(),
    getWorkflowWithId: jest.fn(),
    getWorkflowInstance: jest.fn().mockReturnValue(undefined),
    getLifecycleManager: jest.fn(),
    getScheduler: jest.fn(),
    startWorkflow: jest.fn(),
    registerWorkflow: jest.fn(),
    cancelWorkflowInstance: jest.fn(),
  };
}

/** Points the mock runner's lookups at its own `registry` and `runs`. */
export function resetRunner(runner: any, registry: any[], runs: any[] = []): void {
  runner.registry = registry;
  runner.runs = runs;
  runner.isInitialized.mockReturnValue(true);
  runner.getRegisteredWorkflows.mockImplementation(() => [...runner.registry]);
  runner.getWorkflowByName.mockImplementation((nameSpace: string, name: string, version?: string) =>
    runner.registry.find((w: any) => w.nameSpace === nameSpace && w.name === name && (!version || w.version === version)));
  runner.getWorkflowWithId.mockImplementation((id: string) => {
    const found = runner.registry.find((w: any) => workflowId(w) === id);
    return found ? { ...found, status: 'ACTIVE', errors: [] } : undefined;
  });
  runner.getWorkflowInstance.mockReturnValue(undefined);
  runner.getScheduler.mockReturnValue({ getSchedulesForWorkflow: jest.fn().mockReturnValue([]), getSchedules: jest.fn().mockReturnValue([]) });
  runner.startWorkflow.mockImplementation(async () => `run-${runner.startWorkflow.mock.calls.length}`);
  runner.getLifecycleManager.mockReturnValue({
    getWorkflowInstance: jest.fn().mockReturnValue(undefined),
    getInstancesByWorkflowId: jest.fn().mockReturnValue([]),
    getAllWorkflowInstances: jest.fn().mockReturnValue([]),
    getInstanceStatsSnapshot: jest.fn(async () => ({ stats: { byWorkflowDefinition: [] }, instancesWithFailedSteps: {} })),
    getWorkflowHistoryById: jest.fn(async (id: string) => runner.runs.find((r: any) => r.id === id) || null),
    getWorkflowHistory: jest.fn(async (_filter: any, _pagination: any, scope: any) => {
      const instances = runner.runs.filter((r: any) =>
        r.tenantId === scope?.tenantId &&
        (!scope?.initiator || r.data.__identity.userId === scope.initiator.userId));
      return { instances, pagination: { page: 1, limit: 100, total: instances.length, pages: 1 } };
    }),
  });
}

/**
 * A request context for `who` in `partner`, whose service registry hands out the
 * real access service and workflow service. `extra` adds more services.
 */
export function contextFor(who: any, partner: any = CLIENT, extra: Record<string, (ctx: any) => any> = {}): any {
  const roleList = (who?.memberships || [])
    .filter((m: any) => String(m.clientId) === String(partner?._id))
    .flatMap((m: any) => m.roles);
  const context: any = {
    user: who,
    partner,
    state: {},
    log: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    hasRole: (role: string) => roleList.includes(role),
    hasAnyRole: (roles: string[]) => roles.some((role) => roleList.includes(role)),
    colors: { green: (t: string) => t, red: (t: string) => t, yellow: (t: string) => t },
  };
  context.getService = (id: string) => {
    if (extra[id]) return extra[id](context);
    if (id === WORKFLOW_ACCESS_SERVICE_ID) {
      return new WorkflowAccessService({
        platformDefault: 'legacy-open',
        findTeamIds: async () => [],
        findBusinessUnits: async () => [],
      } as any, context);
    }
    if (id === WORKFLOW_SERVICE_ID) return new ReactoryWorkflowService({} as any, context);
    return undefined;
  };
  return context;
}
