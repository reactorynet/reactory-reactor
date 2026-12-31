/**
 * The programme reconciler reads and controls its children as the programme's
 * owner.
 *
 * A child is started as the owner, so under the run rule (`runAccess.ts` on the
 * host server: a run's starter, workflow administrators and operators of its
 * client, platform roles) the owner may read and cancel it; the reconciler looks
 * children up, reads their status and cancels them as the owner. A start that made
 * no child is an attempt; a package is re-armed only when no child can exist.
 *
 * Against the host server's real workflow service and access service; only the
 * runner is replaced by data.
 */
import { describe, it, expect, beforeEach, afterAll, jest } from '@jest/globals';

const mockRunnerHolder: { current: any } = { current: null };

jest.mock('@reactory/server-modules/reactory-core/workflow/WorkflowRunner/WorkflowRunner', () => ({
  WorkflowRunner: { getInstance: jest.fn(() => mockRunnerHolder.current) },
}));

import {
  CLIENT,
  OPEN_WORKFLOW,
  PLAIN_USER,
  OTHER_USER,
  contextFor,
  mockRunner,
  resetRunner,
  run,
  workflowId,
} from '../support/workflowServiceHarness';
import { ObjectId } from 'mongodb';
import WorkflowProgrammeService from '../../services/reactor/WorkflowProgrammeService';
import { InMemoryProgrammeStore } from '../../services/reactor/__tests__/support/InMemoryProgrammeStore';

const runner = mockRunner();
mockRunnerHolder.current = runner;

/** The reconciler's identity: the system account, SYSTEM as a membership role of its client. */
const SYSTEM_ACCOUNT = {
  _id: 'a0000000000000000000000f',
  id: 'a0000000000000000000000f',
  email: 'system@example.test',
  memberships: [{ clientId: CLIENT._id, organizationId: null as any, businessUnitId: null as any, roles: ['SYSTEM'], enabled: true }],
};

const OPEN_ID = workflowId(OPEN_WORKFLOW);
const DISPATCH_ID = 'wave-1:p1:abc';
const MINUTE = 60_000;

/** The child the owner's dispatch started, carrying its dispatch id in its input. */
const childRun = () => {
  const r: any = run('child-1', PLAIN_USER, CLIENT.key);
  r.data.inputs = { dispatchId: DISPATCH_ID, programmeId: 'wave-1', packageId: 'p1' };
  return r;
};

const options = (now: Date): any => ({
  now,
  staleMs: 2 * MINUTE,
  leaseMs: 55_000,
  maxDispatchesPerTick: 4,
  maxVerificationsPerTick: 3,
  verificationIntervalMs: 5 * MINUTE,
});

let store: InMemoryProgrammeStore;
let service: any;

const programme = (now: Date, pkg: Record<string, any>): any => ({
  programmeId: 'wave-1',
  name: 'Wave',
  state: 'active',
  ownerUserId: PLAIN_USER._id,
  ownerEmail: PLAIN_USER.email,
  partnerKey: CLIENT.key,
  childWorkflowId: OPEN_ID,
  slaMinutes: 45,
  maxAttempts: 3,
  packages: [{ id: 'p1', title: 'p1', dependsOn: [], attempt: 1, stallCount: 0, ...pkg }],
  lastProgressAt: new Date(now.getTime() - 10 * MINUTE),
  createdAt: new Date(now.getTime() - 60 * MINUTE),
});

const savedSystemEmail = process.env.SYSTEM_USER_EMAIL;
afterAll(() => {
  if (savedSystemEmail === undefined) delete process.env.SYSTEM_USER_EMAIL;
  else process.env.SYSTEM_USER_EMAIL = savedSystemEmail;
});

beforeEach(async () => {
  jest.clearAllMocks();
  // The reconciler's schedule runs as the system account.
  process.env.SYSTEM_USER_EMAIL = SYSTEM_ACCOUNT.email;
  resetRunner(runner, [OPEN_WORKFLOW], [childRun()]);
  store = new InMemoryProgrammeStore();
  service = Object.create(WorkflowProgrammeService.prototype);
  service.context = contextFor(SYSTEM_ACCOUNT);
  service.store = store;
  service.ghVerifier = jest.fn(async () => ({ kind: 'skipped' }));
  service.ownerContextBuilder = jest.fn(async ({ userId }: any) =>
    (String(userId) === PLAIN_USER._id ? contextFor(PLAIN_USER) : undefined));
});

describe('the reconciler and a child its owner started', () => {
  it('finds the child by its dispatch id, adopts it, and starts no second child', async () => {
    const now = new Date('2026-12-31T12:00:00Z');
    await store.create(programme(now, {
      state: 'dispatching',
      dispatchId: DISPATCH_ID,
      dispatchedAt: new Date(now.getTime() - 10 * MINUTE),
    }));

    const tick = await service.tickProgramme('wave-1', options(now));

    const pkg = (await store.findByProgrammeId('wave-1') as any).packages[0];
    expect(tick.adopted).toBe(1);
    expect(pkg.state).toBe('running');
    expect(pkg.childInstanceId).toBe('child-1');
    expect(runner.startWorkflow).not.toHaveBeenCalled();
  });

  it('reads the child\'s status as the owner', async () => {
    const now = new Date('2026-12-31T12:00:00Z');
    const p = programme(now, { state: 'running', childInstanceId: 'child-1' });
    const status = await service.childStatusLookup('child-1', p);
    expect(status?.id).toBe('child-1');
  });

  it('can cancel the child it started (a dispatch that could not be adopted)', async () => {
    const now = new Date('2026-12-31T12:00:00Z');
    const outcome = await service.cancelChild('child-1', programme(now, { state: 'running' }));
    expect(outcome).toEqual({ cancelled: true });
    expect(runner.cancelWorkflowInstance).toHaveBeenCalledWith('child-1');
  });

  it('when the owner\'s context cannot be built, records the failure and starts no second child', async () => {
    const now = new Date('2026-12-31T12:00:00Z');
    service.ownerContextBuilder = jest.fn(async () => { throw new Error('user not found'); });
    await store.create(programme(now, {
      state: 'dispatching',
      dispatchId: DISPATCH_ID,
      dispatchedAt: new Date(now.getTime() - 10 * MINUTE),
    }));

    await (service.clock = () => (now), service.reconcile({}));

    const pkg = (await store.findByProgrammeId('wave-1') as any).packages[0];
    expect(pkg.state).toBe('dispatching');
    expect(pkg.dispatchId).toBe(DISPATCH_ID);
    expect(runner.startWorkflow).not.toHaveBeenCalled();
    expect(pkg.lastError).toMatch(/user not found/);
    expect(pkg.lastError).toMatch(/not re-armed/);
  });

  it('a programme with no client key does not act: no lookup, no start', async () => {
    const now = new Date('2026-12-31T12:00:00Z');
    await store.create({ ...programme(now, {
      state: 'dispatching',
      dispatchId: DISPATCH_ID,
      dispatchedAt: new Date(now.getTime() - 10 * MINUTE),
    }), partnerKey: undefined });

    await (service.clock = () => (now), service.reconcile({}));

    expect((await store.findByProgrammeId('wave-1') as any).packages[0].lastError).toMatch(/records no client/);
    expect(service.ownerContextBuilder).not.toHaveBeenCalled();
    expect(runner.startWorkflow).not.toHaveBeenCalled();
  });

  it('when the owner\'s runs cannot be listed, a missing child is not taken for "none"', async () => {
    const now = new Date('2026-12-31T12:00:00Z');
    // A store that cannot limit a list to the runs a person started answers every such list empty.
    runner.getLifecycleManager().getWorkflowHistory.mockImplementation(async () => ({ instances: [], pagination: { total: 0 } }));
    const known: any = run('child-0', PLAIN_USER, CLIENT.key);
    runner.runs.push(known);
    await store.create({
      ...programme(now, {
        state: 'dispatching',
        dispatchId: DISPATCH_ID,
        dispatchedAt: new Date(now.getTime() - 10 * MINUTE),
      }),
      packages: [
        { id: 'p0', title: 'p0', dependsOn: [], state: 'running', attempt: 1, stallCount: 0, childInstanceId: 'child-0', lastProgressAt: now },
        { id: 'p1', title: 'p1', dependsOn: [], state: 'dispatching', attempt: 1, stallCount: 0, dispatchId: DISPATCH_ID, dispatchedAt: new Date(now.getTime() - 10 * MINUTE) },
      ],
    });

    const result = await (service.clock = () => (now), service.reconcile({}));

    const p1 = (await store.findByProgrammeId('wave-1') as any).packages.find((p: any) => p.id === 'p1');
    expect(p1.state).toBe('dispatching');
    expect(p1.dispatchId).toBe(DISPATCH_ID);
    expect(runner.startWorkflow).not.toHaveBeenCalled();
    expect(p1.lastError).toMatch(/cannot be listed/);
    expect(p1.lastError).toMatch(/not re-armed/);
    void result;
  });

  it('the owner\'s context must be in the programme\'s client', async () => {
    const now = new Date('2026-12-31T12:00:00Z');
    service.ownerContextBuilder = jest.fn(async () => contextFor(PLAIN_USER, { _id: 'c9', key: 'elsewhere' }));
    await expect(service.startChild(programme(now, { state: 'dispatching' }), { id: 'p1' }, 'd-1')).rejects.toThrow(/could not act as the owner/);
    expect(runner.startWorkflow).not.toHaveBeenCalled();
  });

  it('with no child yet to confirm the owner\'s list, a dispatch with no child found is not re-armed', async () => {
    const now = new Date('2026-12-31T12:00:00Z');
    resetRunner(runner, [OPEN_WORKFLOW], []);
    await store.create(programme(now, {
      state: 'dispatching',
      dispatchId: DISPATCH_ID,
      dispatchedAt: new Date(now.getTime() - 10 * MINUTE),
    }));

    await (service.clock = () => now, service.reconcile({}));

    const pkg = (await store.findByProgrammeId('wave-1') as any).packages[0];
    expect(pkg.state).toBe('dispatching');
    expect(pkg.dispatchId).toBe(DISPATCH_ID);
    expect(pkg.lastError).toMatch(/cannot tell/);
    expect(runner.startWorkflow).not.toHaveBeenCalled();
  });

  it('a dispatch whose start never reached the workflow service is re-armed and started once', async () => {
    const now = new Date('2026-12-31T12:00:00Z');
    resetRunner(runner, [OPEN_WORKFLOW], []);
    await store.create(programme(now, {
      state: 'dispatching',
      dispatchId: DISPATCH_ID,
      dispatchedAt: new Date(now.getTime() - 10 * MINUTE),
      startNotAttempted: true,
    }));

    await (service.clock = () => now, service.reconcile({}));

    expect(runner.startWorkflow).toHaveBeenCalledTimes(1);
  });

  it('a caller cannot set the reconciler\'s clock or its stale window', async () => {
    const now = new Date('2026-12-31T12:00:00Z');
    // One adopted child the owner can read and list, so "no child" can be concluded.
    resetRunner(runner, [OPEN_WORKFLOW], [run('child-0', PLAIN_USER, CLIENT.key)]);
    service.clock = () => now;
    await store.create({
      ...programme(now, {}),
      packages: [
        { id: 'p0', title: 'p0', dependsOn: [], state: 'running', attempt: 1, stallCount: 0, childInstanceId: 'child-0', lastProgressAt: now },
        { id: 'p1', title: 'p1', dependsOn: [], state: 'dispatching', attempt: 1, stallCount: 0, dispatchId: DISPATCH_ID, dispatchedAt: new Date(now.getTime() - 30_000) },
      ],
    });

    await service.reconcile({ now: new Date(now.getTime() + 60 * MINUTE), staleMs: 1, leaseMs: 1 } as any);

    // Still inside the server's stale window: nothing is re-armed or started.
    const p1 = (await store.findByProgrammeId('wave-1') as any).packages.find((p: any) => p.id === 'p1');
    expect(p1.dispatchId).toBe(DISPATCH_ID);
    expect(runner.startWorkflow).not.toHaveBeenCalled();

    // Past the server's window, with the list confirmed, it is re-armed and started once.
    service.clock = () => new Date(now.getTime() + 10 * MINUTE);
    await service.reconcile({});
    expect(runner.startWorkflow).toHaveBeenCalledTimes(1);
  });

});

describe('who may act on a programme', () => {
  const OTHER = { _id: 'c2c2c2c2c2c2c2c2c2c2c2c2', key: 'client-b' };
  const asPerson = (who: any, partner: any = CLIENT, roles: string[] = []) => {
    const ctx: any = contextFor(roles.length > 0 ? { ...who, memberships: [{ clientId: partner._id, roles, enabled: true }] } : who, partner);
    ctx.hasRole = (role: string) => roles.includes(role);
    service.context = ctx;
  };

  beforeEach(async () => {
    await store.create(programme(new Date('2026-12-31T12:00:00Z'), { state: 'running', childInstanceId: 'child-1', dispatchId: DISPATCH_ID }));
  });

  it('an administrator of another client can neither read nor control it', async () => {
    asPerson(OTHER_USER, OTHER, ['ADMIN']);
    expect((await service.getProgramme({ programmeId: 'wave-1' })).found).toBe(false);
    expect((await service.pause({ programmeId: 'wave-1' })).ok).not.toBe(true);
    expect((await service.listProgrammes({})).programmes).toEqual([]);
  });

  it('another client\'s programme gets the same answer as a missing one', async () => {
    asPerson(OTHER_USER, OTHER, ['ADMIN']);
    const strip = (answer: any, id: string) => JSON.parse(JSON.stringify(answer).split(id).join('<id>'));
    expect(strip(await service.getProgramme({ programmeId: 'wave-1' }), 'wave-1')).toEqual(strip(await service.getProgramme({ programmeId: 'no-such' }), 'no-such'));
    for (const verb of ['pause', 'resume', 'abort'] as const) {
      expect(strip(await (service as any)[verb]({ programmeId: 'wave-1' }), 'wave-1')).toEqual(strip(await (service as any)[verb]({ programmeId: 'no-such' }), 'no-such'));
    }
  });

  it('a caller with no user gets the same answer whether or not the programme exists', async () => {
    service.context = { ...contextFor(PLAIN_USER, CLIENT), user: undefined } as any;
    const strip = (answer: any, id: string) => JSON.parse(JSON.stringify(answer).split(id).join('<id>'));
    expect(strip(await service.getProgramme({ programmeId: 'wave-1' }), 'wave-1')).toEqual(strip(await service.getProgramme({ programmeId: 'no-such' }), 'no-such'));
    expect(strip(await service.pause({ programmeId: 'wave-1' }), 'wave-1')).toEqual(strip(await service.pause({ programmeId: 'no-such' }), 'no-such'));
  });

  it('an administrator of its client can', async () => {
    asPerson(OTHER_USER, CLIENT, ['ADMIN']);
    expect((await service.getProgramme({ programmeId: 'wave-1' })).found).toBe(true);
    expect((await service.listProgrammes({})).programmes.map((p: any) => p.programmeId)).toEqual(['wave-1']);
  });

  it('only the reconciler ticks every programme; a person ticks one they may control', async () => {
    asPerson(OTHER_USER);
    await expect(service.reconcile({})).rejects.toThrow(/system context or a platform role/);
    await expect(service.reconcile({ programmeId: 'wave-1' })).rejects.toThrow(/owner or an administrator/);
    // Another client's programme is answered as a missing one.
    asPerson(PLAIN_USER, OTHER);
    await expect(service.reconcile({ programmeId: 'wave-1' })).rejects.toThrow(/No programme "wave-1"/);
    await expect(service.reconcile({ programmeId: 'no-such' })).rejects.toThrow(/No programme "no-such"/);
    asPerson(PLAIN_USER);
    await expect(service.reconcile({ programmeId: 'wave-1' })).resolves.toMatchObject({ programmes: 1 });
  });

  it('the system context ticks every programme: the configured account, or SYSTEM on the user record', async () => {
    const previous = process.env.SYSTEM_USER_EMAIL;
    delete process.env.SYSTEM_USER_EMAIL;
    try {
      (service as any).context = { ...(service as any).context, user: { _id: new ObjectId(), email: 'system@example.test', roles: ['SYSTEM'] }, partner: undefined };
      await expect(service.reconcile({})).resolves.toMatchObject({ programmes: 1 });
      // A membership role named SYSTEM does not count.
      (service as any).context = { ...(service as any).context, user: { _id: new ObjectId(), email: 'x@example.test', roles: [] }, hasRole: () => true, hasAnyRole: () => true };
      await expect(service.reconcile({})).rejects.toThrow(/system context/);
    } finally {
      if (previous === undefined) delete process.env.SYSTEM_USER_EMAIL; else process.env.SYSTEM_USER_EMAIL = previous;
    }
  });

  it('the server\'s system context, the one a run without an identity gets, ticks every programme and nothing more', async () => {
    const runtime = require('@reactory/server-modules/reactory-core/workflow/YamlFlow/execution/YamlFlowRuntime');
    const previousSystem = runtime.getSystemContext();
    const previousEmail = process.env.SYSTEM_USER_EMAIL;
    delete process.env.SYSTEM_USER_EMAIL;
    // Mongoose ObjectIds, as user documents carry them (their `_id` is themselves).
    const MongooseId = require('mongoose').Types.ObjectId;
    const startupUser = { _id: new MongooseId(), email: 'startup@example.test', roles: [] as string[] };
    runtime.configureYamlFlowRuntime({ registry: runtime.getYamlStepRegistry(), systemContext: { user: startupUser } });
    try {
      // A step context rebuilt for that user (another object, the same id).
      const stepContext = { ...contextFor({ ...startupUser, memberships: [{ clientId: CLIENT._id, roles: ['SYSTEM'], enabled: true }] }), partner: CLIENT };
      (service as any).context = stepContext;
      await expect(service.reconcile({})).resolves.toMatchObject({ programmes: 1 });
      // It is not the reconciler for anything else: no outcome for another
      // owner's dispatch, no read of another owner's programme.
      expect((await service.reportPackageOutcome({ dispatchId: DISPATCH_ID, status: 'completed' } as any)).reported).toBe(false);
      expect((await service.getProgramme({ programmeId: 'wave-1' })).found).toBe(false);
      // Another user with the same email is not that context.
      (service as any).context = { ...stepContext, user: { ...startupUser, _id: new MongooseId() } };
      await expect(service.reconcile({})).rejects.toThrow(/system context/);
    } finally {
      runtime.configureYamlFlowRuntime({ registry: runtime.getYamlStepRegistry(), systemContext: previousSystem });
      if (previousEmail === undefined) delete process.env.SYSTEM_USER_EMAIL; else process.env.SYSTEM_USER_EMAIL = previousEmail;
    }
  });

  it('a package outcome is accepted only from the owner or the reconciler', async () => {
    asPerson(OTHER_USER);
    expect((await service.reportPackageOutcome({ dispatchId: DISPATCH_ID, status: 'completed' } as any)).reported).toBe(false);
    asPerson(PLAIN_USER, OTHER);
    expect((await service.reportPackageOutcome({ dispatchId: DISPATCH_ID, status: 'completed' } as any)).reported).toBe(false);
    asPerson(PLAIN_USER);
    expect((await service.reportPackageOutcome({ dispatchId: DISPATCH_ID, status: 'completed' } as any)).reported).toBe(true);
  });

  it('a package status is shown only to those who may read the programme', async () => {
    asPerson(OTHER_USER);
    expect((await service.getPackageStatus({ dispatchId: DISPATCH_ID })).found).toBe(false);
    asPerson(PLAIN_USER);
    expect((await service.getPackageStatus({ dispatchId: DISPATCH_ID })).found).toBe(true);
  });

  it('a programme cannot be created without a client', async () => {
    service.context = { ...contextFor(PLAIN_USER), partner: undefined };
    expect((await service.createProgramme({ name: 'Wave', childWorkflowId: workflowId(OPEN_WORKFLOW), packages: [{ id: 'p1' }] } as any)).code).toBe('no_client');
  });
});

describe('start attempts', () => {
  beforeEach(() => {
    // A failed package notifies its owner; no mail or task store here.
    service.notifyProgramme = jest.fn(async () => ({ channel: 'none' }));
    service.notifyPackage = jest.fn(async () => ({ channel: 'none' }));
  });

  /** Ticks until the package settles or `ticks` run out; the clock moves a minute per tick. */
  const tickUntilSettled = async (start: Date, ticks: number) => {
    for (let n = 0; n < ticks; n += 1) {
      const at = new Date(start.getTime() + n * MINUTE);
      service.clock = () => at;
      await service.reconcile({});
      const pkg = (await store.findByProgrammeId('wave-1') as any).packages[0];
      if (pkg.state === 'failed' || pkg.state === 'running') return pkg;
    }
    return (await store.findByProgrammeId('wave-1') as any).packages[0];
  };

  it('a start the workflow service refuses is an attempt: retried up to maxAttempts, then the package fails with the error', async () => {
    const now = new Date('2026-12-31T12:00:00Z');
    await store.create(programme(now, { state: 'ready', attempt: 0 }));
    runner.startWorkflow.mockImplementation(async () => { throw new Error('Workflow not registered: id="x" version="1.0.0"'); });

    const pkg = await tickUntilSettled(now, 10);

    expect(pkg.state).toBe('failed');
    expect(pkg.attempt).toBe(3);
    expect(pkg.lastError).toMatch(/made no child: Workflow not registered/);
  });

  it('a start whose owner context cannot be built is an attempt as well', async () => {
    const now = new Date('2026-12-31T12:00:00Z');
    await store.create(programme(now, { state: 'ready', attempt: 0 }));
    service.ownerContextBuilder = jest.fn(async () => { throw new Error('user not found'); });

    const pkg = await tickUntilSettled(now, 10);

    expect(pkg.state).toBe('failed');
    expect(pkg.attempt).toBe(3);
    expect(pkg.lastError).toMatch(/user not found/);
    expect(runner.startWorkflow).not.toHaveBeenCalled();
  });

  it('a start that may have reached the engine is not re-armed while the reconciler cannot tell', async () => {
    const now = new Date('2026-12-31T12:00:00Z');
    resetRunner(runner, [OPEN_WORKFLOW], []);
    await store.create(programme(now, { state: 'ready', attempt: 0 }));
    runner.startWorkflow.mockImplementation(async () => { throw new Error('socket hang up'); });

    const pkg = await tickUntilSettled(now, 10);

    expect(pkg.state).toBe('dispatching');
    expect(runner.startWorkflow).toHaveBeenCalledTimes(1);
    expect(pkg.lastError).toMatch(/cannot tell/);
  });
});

describe('which start errors made no child', () => {
  const { isStartRefusal } = require('../../services/reactor/WorkflowProgrammeService');
  const { InsufficientPermissions } = require('@reactory/server-core/exceptions');
  const { UserWorkflowStartError } = require('@reactory/server-modules/reactory-core/workflow/definitions/userWorkflowStart');
  const { WorkflowIdentityError } = require('@reactory/server-modules/reactory-core/workflow/YamlFlow/execution/WorkflowIdentity');

  it('recognises the server\'s own errors for a start that created no instance', () => {
    expect(isStartRefusal(new InsufficientPermissions('not allowed'))).toBe(true);
    expect(isStartRefusal(Object.assign(new Error('denied'), { code: 'USER-401' }))).toBe(true);
    expect(isStartRefusal(new UserWorkflowStartError('USER_WORKFLOWS_NOT_ENABLED', 'user-owned workflows are turned off'))).toBe(true);
    expect(isStartRefusal(new WorkflowIdentityError('USER_NOT_FOUND', 'no such user', { userId: 'u1' }))).toBe(true);
    expect(isStartRefusal(new Error('Workflow not registered: id="x" version="1.0.0"'))).toBe(true);
    expect(isStartRefusal(new Error('Workflow host not initialized'))).toBe(true);
    expect(isStartRefusal(new Error("YAML workflow a.b@1.0.0 could not be parsed from '/x.yaml': bad"))).toBe(true);
  });

  it('treats anything else as a start that may have reached the engine', () => {
    expect(isStartRefusal(new Error('socket hang up'))).toBe(false);
    expect(isStartRefusal(new Error('Operation timed out after 30000ms'))).toBe(false);
    expect(isStartRefusal(undefined)).toBe(false);
  });
});
