import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { ObjectId } from 'mongodb';

/**
 * REACTORY-302016408 — the merge race that wedged whole programmes.
 *
 * A package whose child PARKED (`blocked_needs_human`, pull request open) reported
 * `failed`, and the reconciler wrote that straight into the terminal `failed` state.
 * When the pull request had already been merged — the two production cases were 31
 * seconds and 9 minutes after the merge — nothing could correct it: `failed` is
 * terminal, `reportPackageOutcome` refused the correction ("Package \"wp-01\" is
 * already failed."), and `dependencyVerdict` had already turned every dependent into
 * `blocked`. The only recovery was aborting the programme and re-creating it.
 *
 * The three sequences the ticket names are pinned here, in order:
 *
 *   (a) merge → wake → the child reports blocked
 *   (b) wake → the child reports blocked → merge
 *   (c) a genuine failure still fails, and still blocks its dependents
 *
 * plus the revive (`rearmPackage`) that corrects a package that already failed, and
 * the `gh` self-check that corrects one nobody had to ask about.
 */

const mockTaskSave = jest.fn(async function (this: any) {
  return this;
});

jest.mock('@reactory/server-modules/reactory-core/models/Task', () => {
  const Model: any = function (this: any, doc: any) {
    Object.assign(this, doc, { _id: new ObjectId() });
  };
  Model.prototype.save = mockTaskSave;
  return { __esModule: true, default: Model };
});

import WorkflowProgrammeService, {
  COMMUNICATOR_SERVICE_ID,
  DEFAULT_CHILD_WORKFLOW_ID,
  DEFAULT_MAX_MERGE_VERIFICATIONS,
  WORKFLOW_SERVICE_ID,
  mergeVerificationBound,
  normaliseChildStatus,
} from '../WorkflowProgrammeService';
import { InMemoryProgrammeStore } from './support/InMemoryProgrammeStore';

const ownerId = new ObjectId();
const otherId = new ObjectId();
const PROGRAMME_ID = 'workspace-git-wave-3';
const T0 = new Date('2026-12-31T19:27:00.000Z');
const PR = 'https://github.com/reactorynet/reactory-reactor/pull/301';

const minutes = (value: number) => value * 60_000;
const at = (offsetMinutes: number) => new Date(T0.getTime() + minutes(offsetMinutes));

let store: InMemoryProgrammeStore;
let service: WorkflowProgrammeService;
let communicator: { send: any };
let workflowService: any;

const buildContext = (user: any): any => ({
  user,
  partner: { key: 'tenant-a' },
  log: jest.fn(),
  hasRole: (role: string) => (user?.roles || []).includes(role),
  getService: (id: string) => {
    if (id === COMMUNICATOR_SERVICE_ID) return communicator;
    if (id === WORKFLOW_SERVICE_ID) return workflowService;
    return null;
  },
});

const baseProgramme = (overrides: Record<string, any> = {}): any => ({
  programmeId: PROGRAMME_ID,
  name: 'Workspace + Git wave 3',
  state: 'active',
  ownerUserId: ownerId,
  ownerEmail: 'owner@example.com',
  childWorkflowId: DEFAULT_CHILD_WORKFLOW_ID,
  slaMinutes: 45,
  maxAttempts: 3,
  packages: [],
  ...overrides,
});

const pkg = (overrides: Record<string, any> = {}): any => ({
  id: 'wp-07',
  title: 'Package 07',
  dependsOn: [],
  state: 'running',
  attempt: 1,
  stallCount: 0,
  dispatchId: 'dispatch-wp-07',
  childInstanceId: 'child-1',
  ...overrides,
});

beforeEach(() => {
  store = new InMemoryProgrammeStore();
  communicator = { send: jest.fn(async () => ({ success: true })) };
  workflowService = {
    startWorkflow: jest.fn(async () => ({ id: 'child-1' })),
    cancelWorkflowInstance: jest.fn(async () => ({ success: true })),
    getWorkflowHistory: jest.fn(async () => ({ instances: [] })),
  };

  service = Object.create(WorkflowProgrammeService.prototype);
  service.context = buildContext({ _id: ownerId, email: 'owner@example.com', roles: ['USER'] }) as any;
  service.store = store;
  service.ownerContextBuilder = jest.fn(async () => undefined) as any;
  service.ghVerifier = jest.fn(async () => ({ kind: 'skipped' })) as any;
  mockTaskSave.mockClear();
});

const merged = (sha = 'c494be34') =>
  jest.fn(async () => ({ kind: 'merged', mergedSha: sha, prUrl: PR })) as any;
const stillOpen = () => jest.fn(async () => ({ kind: 'open', prUrl: PR })) as any;

const packageOf = (id = 'wp-07') =>
  store.snapshot(PROGRAMME_ID)!.packages.find((entry) => entry.id === id)!;

// ── (a) merge → wake → the child reports blocked ─────────────────────────────

describe('(a) the merge lands BEFORE the child wakes and reports blocked', () => {
  it('keeps the package alive, verifies the merge, and never blocks the dependents', async () => {
    store.seed(
      baseProgramme({
        packages: [
          pkg({ prUrl: PR }),
          pkg({ id: 'wp-10', dependsOn: ['wp-07'], state: 'pending', attempt: 0, dispatchId: undefined, childInstanceId: undefined }),
        ],
      }),
    );
    service.ghVerifier = merged('c494be34');

    // 19:27:29Z — the parked task is completed, the child wakes and pushes a park.
    const report: any = await service.reportPackageOutcome({
      dispatchId: 'dispatch-wp-07',
      status: 'blocked',
      prUrl: PR,
      error: "ProcessAITicket run ended with runStatus 'blocked' (pull request state OPEN)",
    });

    expect(report.reported).toBe(true);
    // NOT terminal. The verdict belongs to `gh`, not to the parked child.
    expect(report.state).toBe('running');
    expect(report.awaitingVerification).toBe(true);
    expect(packageOf().state).toBe('running');

    // 19:27:35Z — the tick reads GitHub, which says MERGED.
    const tick: any = await service.reconcile({ programmeId: PROGRAMME_ID, now: at(0) });

    const pkg7 = packageOf();
    expect(pkg7.state).toBe('succeeded');
    expect(pkg7.mergedSha).toBe('c494be34');
    expect(pkg7.outcomeSource).toBe('gh');
    expect(tick.settled).toBe(0);
    expect(store.snapshot(PROGRAMME_ID)!.state).toBe('active');

    // The dependent was never blocked: the same tick promoted it and dispatched it.
    expect(packageOf('wp-10').state).toBe('running');
    expect(tick.dispatched).toBe(1);
    expect(store.snapshot(PROGRAMME_ID)!.state).toBe('active');  });

  it('reports a parked run as blocked, not failed, from the child script', () => {
    // The mapping itself: 'blocked' is its own verdict, so the reconciler can tell a
    // park awaiting a human from a run that genuinely failed.
    expect(normaliseChildStatus('blocked')).toBe('blocked');
    expect(normaliseChildStatus('blocked_needs_human')).toBe('blocked');
    expect(normaliseChildStatus('parked')).toBe('blocked');
    expect(normaliseChildStatus('failed')).toBe('failed');
  });
});

// ── (b) wake → the child reports blocked → the merge lands later ─────────────

describe('(b) the child reports blocked FIRST and the merge lands afterwards', () => {
  it('waits, counts its verifications, and succeeds when the pull request merges', async () => {
    store.seed(
      baseProgramme({
        packages: [
          pkg({ prUrl: PR }),
          pkg({ id: 'wp-10', dependsOn: ['wp-07'], state: 'pending', attempt: 0, dispatchId: undefined, childInstanceId: undefined }),
        ],
      }),
    );

    const report: any = await service.reportPackageOutcome({
      dispatchId: 'dispatch-wp-07',
      status: 'blocked',
      prUrl: PR,
    });
    expect(report.state).toBe('running');

    // 19:27:29Z — GitHub says OPEN (the merge is one second away).
    service.ghVerifier = stillOpen();
    await service.reconcile({ programmeId: PROGRAMME_ID, now: at(0) });

    expect(packageOf().state).toBe('running');
    expect(packageOf().mergeVerifications).toBe(1);
    // Nothing was poisoned while we wait.
    expect(packageOf('wp-10').state).toBe('pending');
    expect(store.snapshot(PROGRAMME_ID)!.state).toBe('active');

    // 19:33 — a second read, still open: still bounded, still waiting.
    await service.reconcile({ programmeId: PROGRAMME_ID, now: at(6) });
    expect(packageOf().mergeVerifications).toBe(2);
    expect(packageOf().state).toBe('running');

    // 19:39 — the merge is visible now.
    service.ghVerifier = merged('c494be34');
    await service.reconcile({ programmeId: PROGRAMME_ID, now: at(12) });

    expect(packageOf().state).toBe('succeeded');
    expect(packageOf().mergedSha).toBe('c494be34');
    expect(packageOf().outcomeSource).toBe('gh');

    // The dependent is dispatched rather than blocked.
    await service.reconcile({ programmeId: PROGRAMME_ID, now: at(13) });
    expect(packageOf('wp-10').state).toBe('running');
  });

  it('does not verify more often than the verification interval', async () => {
    store.seed(baseProgramme({ packages: [pkg({ prUrl: PR })] }));
    await service.reportPackageOutcome({ dispatchId: 'dispatch-wp-07', status: 'blocked', prUrl: PR });
    service.ghVerifier = stillOpen();

    await service.reconcile({ programmeId: PROGRAMME_ID, now: at(0) });
    await service.reconcile({ programmeId: PROGRAMME_ID, now: at(1) });
    expect(service.ghVerifier).toHaveBeenCalledTimes(1);
    expect(packageOf().mergeVerifications).toBe(1);
  });
});

// ── (c) a genuine failure still fails, and still blocks its dependents ───────

describe('(c) a genuine failure is unaffected', () => {
  const withDependent = (pkgOverrides: Record<string, any>) =>
    baseProgramme({
      packages: [
        pkg(pkgOverrides),
        pkg({ id: 'wp-10', dependsOn: ['wp-07'], state: 'pending', attempt: 0, dispatchId: undefined, childInstanceId: undefined }),
      ],
    });

  it('fails a package with no pull request immediately, and blocks its dependents', async () => {
    store.seed(withDependent({}));

    const report: any = await service.reportPackageOutcome({
      dispatchId: 'dispatch-wp-07',
      status: 'failed',
      error: 'review rejected three times',
    });
    expect(report.state).toBe('failed');
    expect(report.awaitingVerification).toBe(false);

    await service.reconcile({ programmeId: PROGRAMME_ID, now: at(0) });
    expect(packageOf().state).toBe('failed');
    expect(packageOf('wp-10').state).toBe('blocked');
    expect(packageOf('wp-10').lastError).toBe('a dependency did not succeed');
    expect(store.snapshot(PROGRAMME_ID)!.state).toBe('failed');
    expect(service.ghVerifier).not.toHaveBeenCalled();
  });

  it('fails a package whose pull request never merges once the verification budget is spent', async () => {
    store.seed(withDependent({}));

    // A failure WITH a pull request: not taken at face value, but not immortal either.
    const report: any = await service.reportPackageOutcome({
      dispatchId: 'dispatch-wp-07',
      status: 'failed',
      prUrl: PR,
      error: 'review rejected three times',
    });
    expect(report.state).toBe('running');

    service.ghVerifier = stillOpen();
    for (let i = 0; i < DEFAULT_MAX_MERGE_VERIFICATIONS; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await service.reconcile({ programmeId: PROGRAMME_ID, now: at((i + 1) * 6) });
    }

    const pkg7 = packageOf();
    expect(pkg7.state).toBe('failed');
    expect(pkg7.mergeVerifications).toBe(DEFAULT_MAX_MERGE_VERIFICATIONS);
    expect(pkg7.lastError).toContain(`still open after ${DEFAULT_MAX_MERGE_VERIFICATIONS} verification(s)`);
    expect(pkg7.outcomeSource).toBe('gh');

    // Once provoked by the budget, the failure still poisons the dependents.
    await service.reconcile({ programmeId: PROGRAMME_ID, now: at(200) });
    expect(packageOf('wp-10').state).toBe('blocked');
    expect(store.snapshot(PROGRAMME_ID)!.state).toBe('failed');
  });

  it('stops asking GitHub once the budget is spent', async () => {
    store.seed(
      baseProgramme({
        packages: [
          pkg({
            state: 'failed',
            prUrl: PR,
            status: 'failed',
            lastError: 'pull request still open after 12 verification(s)',
            mergeVerifications: DEFAULT_MAX_MERGE_VERIFICATIONS,
            verifiedAt: at(-60),
          }),
        ],
      }),
    );
    service.ghVerifier = stillOpen();

    await service.reconcile({ programmeId: PROGRAMME_ID, now: at(0) });
    expect(service.ghVerifier).not.toHaveBeenCalled();
  });

  it('bounds the budget by the programme, never below the default', () => {
    expect(mergeVerificationBound({ maxAttempts: 3 } as any)).toBe(DEFAULT_MAX_MERGE_VERIFICATIONS);
    expect(mergeVerificationBound({ maxAttempts: 40 } as any)).toBe(40);
    expect(mergeVerificationBound(undefined)).toBe(DEFAULT_MAX_MERGE_VERIFICATIONS);
  });
});

// ── a settled failure that a merge has overtaken is corrected by the tick ─────

describe('a failed package with a pull request is re-read with gh', () => {
  it('revives the package and re-opens the dependents it had blocked, in one tick', async () => {
    store.seed(
      baseProgramme({
        packages: [
          pkg({ state: 'failed', status: 'failed', prUrl: PR, lastError: 'the run did not succeed' }),
          pkg({ id: 'wp-10', dependsOn: ['wp-07'], state: 'blocked', outcomeSource: 'reconciler', lastError: 'a dependency did not succeed', dispatchId: undefined, childInstanceId: undefined }),
        ],
      }),
    );
    service.ghVerifier = merged('c494be34');

    const tick: any = await service.reconcile({ programmeId: PROGRAMME_ID, now: at(0) });

    const pkg7 = packageOf();
    expect(pkg7.state).toBe('succeeded');
    expect(pkg7.mergedSha).toBe('c494be34');
    expect(pkg7.outcomeSource).toBe('gh');
    expect(pkg7.lastError).toBeUndefined();

    // The dependent is re-opened (and, being runnable, dispatched in the same
    // tick) rather than left terminal-blocked, and the programme did not settle on
    // the verdict that has just been corrected.
    expect(packageOf('wp-10').state).toBe('running');
    expect(tick.reopened).toBe(1);
    expect(tick.dispatched).toBe(1);
    expect(store.snapshot(PROGRAMME_ID)!.state).toBe('active');
  });

  it('leaves a failed package with an unmerged pull request alone', async () => {
    store.seed(
      baseProgramme({
        packages: [pkg({ state: 'failed', status: 'failed', prUrl: PR, lastError: 'nope', verifiedAt: at(-60) })],
      }),
    );
    service.ghVerifier = jest.fn(async () => ({ kind: 'closed', prUrl: PR })) as any;

    await service.reconcile({ programmeId: PROGRAMME_ID, now: at(0) });

    expect(packageOf().state).toBe('failed');
    expect(packageOf().lastError).toBe('nope');
  });
});

// ── the operator revive ─────────────────────────────────────────────────────

describe('rearmPackage — reviving a package without rebuilding the programme', () => {
  const wedged = () =>
    baseProgramme({
      state: 'failed',
      completedAt: at(-30),
      notifiedAt: at(-30),
      notifiedEvent: 'failed',
      packages: [
        pkg({ id: 'wp-01', state: 'failed', status: 'failed', dispatchId: 'dispatch-wp-01', lastError: "run ended with runStatus 'blocked'" }),
        pkg({ id: 'wp-02', dependsOn: ['wp-01'], state: 'blocked', outcomeSource: 'reconciler', lastError: 'a dependency did not succeed', dispatchId: undefined, childInstanceId: undefined }),
        pkg({ id: 'wp-03', dependsOn: ['wp-02'], state: 'pending', attempt: 0, dispatchId: undefined, childInstanceId: undefined }),
      ],
    });

  it('revives the package with the merge SHA, reopens the dependents, and audits it', async () => {
    store.seed(wedged());

    const result: any = await service.rearmPackage({
      programmeId: PROGRAMME_ID,
      packageId: 'wp-01',
      mergedSha: 'be8fd5f8',
      reason: 'PR #294 merged at 14:59:41Z, 9 minutes before the programme settled',
    });

    expect(result.rearmed).toBe(true);
    expect(result.state).toBe('succeeded');
    expect(result.evidence).toBe('operator');
    expect(result.programmeState).toBe('active');
    expect(result.reopened).toEqual(['wp-02']);

    const stored = store.snapshot(PROGRAMME_ID)!;
    expect(stored.state).toBe('active');
    const pkg1 = stored.packages.find((entry) => entry.id === 'wp-01')!;
    expect(pkg1.state).toBe('succeeded');
    expect(pkg1.mergedSha).toBe('be8fd5f8');
    expect(pkg1.outcomeSource).toBe('operator');
    expect(pkg1.status).toBe('merged');
    expect(pkg1.lastError).toBeUndefined();

    expect(stored.packages.find((entry) => entry.id === 'wp-02')!.state).toBe('ready');
    expect(stored.packages.find((entry) => entry.id === 'wp-03')!.state).toBe('pending');

    // The revive is on the record, with a person's name on it.
    expect(stored.rearms).toHaveLength(1);
    expect(stored.rearms![0]).toMatchObject({
      packageId: 'wp-01',
      fromState: 'failed',
      fromProgrammeState: 'failed',
      byUserId: String(ownerId),
      byEmail: 'owner@example.com',
      mergedSha: 'be8fd5f8',
      evidence: 'operator',
    });
    expect(stored.rearms![0].reason).toContain('PR #294');
    // The programme settled again after the revive, so its terminal notification
    // dedupe was released rather than suppressing a second, correct message.
    expect(stored.notifiedEvent).toBeUndefined();

    // The wave continues: the reopened dependent is dispatched on the next tick.
    const tick: any = await service.reconcile({ programmeId: PROGRAMME_ID, now: at(0) });
    expect(tick.dispatched).toBe(1);
    expect(packageOf('wp-02').state).toBe('running');
  });

  it('reads the merge from GitHub when no merge SHA is supplied', async () => {
    store.seed(
      baseProgramme({
        state: 'failed',
        packages: [pkg({ id: 'wp-01', state: 'failed', prUrl: PR, dispatchId: 'dispatch-wp-01', status: 'failed' })],
      }),
    );
    service.ghVerifier = merged('be8fd5f8');

    const result: any = await service.rearmPackage({ programmeId: PROGRAMME_ID, packageId: 'wp-01' });

    expect(result.rearmed).toBe(true);
    expect(result.evidence).toBe('gh');
    expect(result.mergedSha).toBe('be8fd5f8');
    expect(packageOf('wp-01').mergedSha).toBe('be8fd5f8');
  });

  it('refuses to revive a package the pull request does not support', async () => {
    store.seed(
      baseProgramme({
        state: 'failed',
        packages: [pkg({ id: 'wp-01', state: 'failed', prUrl: PR, dispatchId: 'dispatch-wp-01', status: 'failed' })],
      }),
    );
    service.ghVerifier = stillOpen();

    const result: any = await service.rearmPackage({ programmeId: PROGRAMME_ID, packageId: 'wp-01' });

    expect(result.rearmed).toBe(false);
    expect(result.code).toBe('not_merged');
    expect(result.reason).toContain('the pull request is open');
    expect(packageOf('wp-01').state).toBe('failed');
    expect(store.snapshot(PROGRAMME_ID)!.state).toBe('failed');
    expect(store.snapshot(PROGRAMME_ID)!.rearms).toBeUndefined();
  });

  it('refuses a revive with no evidence at all', async () => {
    store.seed(wedged());

    const result: any = await service.rearmPackage({ programmeId: PROGRAMME_ID, packageId: 'wp-01' });

    expect(result.rearmed).toBe(false);
    expect(result.code).toBe('no_merge_evidence');
    expect(packageOf('wp-01').state).toBe('failed');
  });

  it('refuses the states that are not a merge race', async () => {
    store.seed(
      baseProgramme({
        packages: [
          pkg({ id: 'done', state: 'succeeded', mergedSha: 'x' }),
          pkg({ id: 'live', state: 'running' }),
          pkg({ id: 'gone', state: 'cancelled' }),
        ],
      }),
    );

    expect(((await service.rearmPackage({ programmeId: PROGRAMME_ID, packageId: 'done', mergedSha: 'y' })) as any).code)
      .toBe('already_succeeded');
    expect(((await service.rearmPackage({ programmeId: PROGRAMME_ID, packageId: 'live', mergedSha: 'y' })) as any).code)
      .toBe('not_terminal');
    expect(((await service.rearmPackage({ programmeId: PROGRAMME_ID, packageId: 'gone', mergedSha: 'y' })) as any).code)
      .toBe('cancelled');
    expect(((await service.rearmPackage({ programmeId: PROGRAMME_ID, packageId: 'nope', mergedSha: 'y' })) as any).code)
      .toBe('package_not_found');
    expect(((await service.rearmPackage({ programmeId: 'other', packageId: 'done', mergedSha: 'y' })) as any).code)
      .toBe('not_found');
  });

  it('is refused for someone who is not the owner, and for the system account', async () => {
    store.seed(wedged());

    service.context = buildContext({ _id: otherId, email: 'stranger@example.com', roles: ['USER'] }) as any;
    const stranger: any = await service.rearmPackage({ programmeId: PROGRAMME_ID, packageId: 'wp-01', mergedSha: 'abc' });
    expect(stranger.rearmed).toBe(false);
    expect(stranger.code).toBe('not_authorised');

    const previous = process.env.SYSTEM_USER_EMAIL;
    process.env.SYSTEM_USER_EMAIL = 'system@reactory.net';
    try {
      service.context = buildContext({ _id: ownerId, email: 'system@reactory.net', roles: ['ADMIN'] }) as any;
      const system: any = await service.rearmPackage({ programmeId: PROGRAMME_ID, packageId: 'wp-01', mergedSha: 'abc' });
      expect(system.rearmed).toBe(false);
      expect(system.code).toBe('system_caller');
    } finally {
      if (previous === undefined) delete process.env.SYSTEM_USER_EMAIL;
      else process.env.SYSTEM_USER_EMAIL = previous;
    }
    expect(packageOf('wp-01').state).toBe('failed');
  });

  it('reopens an ABORTED programme too, keeping the abort on the record', async () => {
    store.seed(
      baseProgramme({
        state: 'aborted',
        abortedAt: at(-10),
        abortReason: 'waved off as wedged',
        packages: [
          pkg({ id: 'wp-07', state: 'failed', dispatchId: 'dispatch-wp-07', status: 'failed' }),
          pkg({ id: 'wp-10', dependsOn: ['wp-07'], state: 'blocked', outcomeSource: 'reconciler', lastError: 'a dependency did not succeed', dispatchId: undefined, childInstanceId: undefined }),
        ],
      }),
    );

    const result: any = await service.rearmPackage({
      programmeId: PROGRAMME_ID,
      packageId: 'wp-07',
      mergedSha: 'c494be34',
    });

    expect(result.rearmed).toBe(true);
    expect(result.audit.fromProgrammeState).toBe('aborted');
    const stored = store.snapshot(PROGRAMME_ID)!;
    expect(stored.state).toBe('active');
    // The abort happened; the audit trail is what says a person reopened it.
    expect(stored.abortReason).toBe('waved off as wedged');
    expect(stored.rearms![0].fromProgrammeState).toBe('aborted');
  });
});

// ── the child's own correction path ─────────────────────────────────────────

describe('reportPackageOutcome as a correction path', () => {
  it('accepts a merge SHA for a failed package and succeeds it', async () => {
    store.seed(
      baseProgramme({
        packages: [
          pkg({ id: 'wp-01', state: 'failed', status: 'failed', prUrl: PR, dispatchId: 'dispatch-wp-01', lastError: 'settled failed' }),
        ],
      }),
    );

    const report: any = await service.reportPackageOutcome({
      dispatchId: 'dispatch-wp-01',
      status: 'completed',
      prUrl: PR,
      mergedSha: 'be8fd5f8',
    });

    expect(report.reported).toBe(true);
    expect(report.state).toBe('succeeded');
    const stored = packageOf('wp-01');
    expect(stored.mergedSha).toBe('be8fd5f8');
    expect(stored.outcomeSource).toBe('push');
    expect(stored.lastError).toBeUndefined();
  });

  it('still refuses a correction without a merge SHA, and refuses another pull request', async () => {
    store.seed(
      baseProgramme({
        packages: [pkg({ id: 'wp-01', state: 'failed', prUrl: PR, dispatchId: 'dispatch-wp-01', status: 'failed' })],
      }),
    );

    const bare: any = await service.reportPackageOutcome({ dispatchId: 'dispatch-wp-01', status: 'failed' });
    expect(bare.reported).toBe(false);
    expect(bare.reason).toContain('already failed');

    const otherPr: any = await service.reportPackageOutcome({
      dispatchId: 'dispatch-wp-01',
      status: 'completed',
      prUrl: 'https://github.com/reactorynet/reactory-reactor/pull/999',
      mergedSha: 'be8fd5f8',
    });
    expect(otherPr.reported).toBe(false);
    expect(packageOf('wp-01').state).toBe('failed');
  });
});
