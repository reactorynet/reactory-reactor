import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { ObjectId } from 'mongodb';

/**
 * Programme → chat notification (REACTORY-302016408/20270101/3523352939).
 *
 * A programme remembers the chat session it was created from, and a work package
 * that reaches `succeeded` pushes a `notification` streaming event onto that
 * session — the same `sendEventToSession` bridge the SSE endpoint reads, so the
 * chat that launched the work sees it finish without polling.
 *
 * The properties pinned here:
 *
 *  1. `createProgramme` records `chatSessionId` / `personaId`, and stores nothing
 *     when the programme was created outside a chat.
 *  2. A package that reaches `succeeded` — by push report, by `gh` verification, or
 *     by operator revive — emits ONE `notification` event onto the launching
 *     session, carrying programme + package + merge evidence.
 *  3. Exactly once: the transition that won is the gate, `succeededNotifiedAt` is
 *     the second, and neither a repeated tick nor a repeated report re-sends.
 *  4. A programme with no session emits nothing, a throwing bridge is logged and
 *     swallowed, and the transition, the Task and the tick all still succeed.
 *  5. The existing Task / communicator channels are unchanged.
 */

const mockTaskSave = jest.fn(async function (this: any) {
  return this;
});
const mockTaskDocuments: any[] = [];

jest.mock('@reactory/server-modules/reactory-core/models/Task', () => {
  const Model: any = function (this: any, doc: any) {
    mockTaskDocuments.push(doc);
    Object.assign(this, doc, { _id: new ObjectId() });
  };
  Model.prototype.save = mockTaskSave;
  return { __esModule: true, default: Model };
});

import WorkflowProgrammeService, {
  COMMUNICATOR_SERVICE_ID,
  DEFAULT_CHILD_WORKFLOW_ID,
  STREAMING_TRANSPORT_SERVICE_ID,
  WORKFLOW_SERVICE_ID,
} from '../WorkflowProgrammeService';
import { StreamingEventType } from '../types/streaming.types';
import { StreamingEventFactory } from '../streaming/StreamingEventFactory';
import { InMemoryProgrammeStore } from './support/InMemoryProgrammeStore';

const ownerId = new ObjectId();
const PROGRAMME_ID = 'p1';
const CHAT_SESSION_ID = 'chat-session-1';
const PR_URL = 'https://github.com/reactorynet/reactory-reactor/pull/9';
const MERGED_SHA = 'abcdef1234567890abcdef1234567890abcdef12';

let store: InMemoryProgrammeStore;
let service: WorkflowProgrammeService;
let communicator: { send: any };
let workflowService: any;
let transportManager: { sendEventToSession: any };

const buildContext = (user: any, deps: Record<string, any> = {}): any => ({
  user,
  partner: { key: 'tenant-a' },
  log: jest.fn(),
  hasRole: (role: string) => (user?.roles || []).includes(role),
  getService: (id: string) => {
    if (id === COMMUNICATOR_SERVICE_ID) return communicator;
    if (id === WORKFLOW_SERVICE_ID) return workflowService;
    if (id === STREAMING_TRANSPORT_SERVICE_ID) return transportManager;
    return null;
  },
  ...deps,
});

const baseProgramme = (overrides: Record<string, any> = {}): any => ({
  programmeId: PROGRAMME_ID,
  name: 'Chat notified programme',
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
  id: 'pkg-1',
  title: 'Package one',
  dependsOn: [],
  state: 'ready',
  attempt: 0,
  stallCount: 0,
  ...overrides,
});

const tickOptions = (now = new Date()): any => ({
  now,
  staleMs: 120_000,
  leaseMs: 55_000,
  maxDispatchesPerTick: 4,
  maxVerificationsPerTick: 3,
  verificationIntervalMs: 5 * 60_000,
});

/** Every event handed to the SSE bridge, in order. */
const sessionEvents = (): any[] =>
  (transportManager.sendEventToSession as any).mock.calls.map((call: any[]) => call[1]);

beforeEach(() => {
  store = new InMemoryProgrammeStore();
  communicator = { send: jest.fn(async () => ({ success: true })) };
  workflowService = {
    startWorkflow: jest.fn(async () => ({ id: 'child-1' })),
    cancelWorkflowInstance: jest.fn(async () => ({ success: true })),
    getWorkflowHistory: jest.fn(async () => ({ instances: [] })),
  };
  transportManager = { sendEventToSession: jest.fn(async () => undefined) };

  service = Object.create(WorkflowProgrammeService.prototype);
  service.context = buildContext({ _id: ownerId, email: 'owner@example.com', roles: ['USER'] });
  service.store = store;
  service.ownerContextBuilder = jest.fn(async () => undefined) as any;
  service.ghVerifier = jest.fn(async () => ({ kind: 'skipped' })) as any;

  mockTaskSave.mockClear();
  mockTaskDocuments.length = 0;
});

// ── 1. the link is stored ────────────────────────────────────────────────────

describe('createProgramme records the launching chat session', () => {
  it('stores chatSessionId and personaId on the programme', async () => {
    const result: any = await service.createProgramme({
      programmeId: 'chat-linked',
      name: 'Chat linked',
      chatSessionId: CHAT_SESSION_ID,
      personaId: 'ReactorAIPersona',
      packages: [{ id: 'pkg-1' }],
    });

    expect(result.created).toBe(true);
    const stored = store.snapshot('chat-linked')!;
    expect(stored.chatSessionId).toBe(CHAT_SESSION_ID);
    expect(stored.personaId).toBe('ReactorAIPersona');

    // Internal link: it must NOT leak into the view a GraphQL resolver returns.
    expect((result.programme as any).chatSessionId).toBeUndefined();
    expect((result.programme as any).personaId).toBeUndefined();
  });

  it('leaves both undefined for a programme created outside a chat', async () => {
    await service.createProgramme({
      programmeId: 'no-chat',
      name: 'No chat',
      packages: [{ id: 'pkg-1' }],
    });

    const stored = store.snapshot('no-chat')!;
    expect(stored.chatSessionId).toBeUndefined();
    expect(stored.personaId).toBeUndefined();
  });

  it('sanitises the ids instead of storing blanks or unresolved tokens', async () => {
    await service.createProgramme({
      programmeId: 'blank-chat',
      name: 'Blank chat',
      chatSessionId: '   ',
      personaId: '${state.personaId}',
      packages: [{ id: 'pkg-1' }],
    });

    const stored = store.snapshot('blank-chat')!;
    expect(stored.chatSessionId).toBeUndefined();
    expect(stored.personaId).toBeUndefined();
  });
});

// ── 2. the push on package success ───────────────────────────────────────────

describe('a package that succeeds notifies the launching chat session', () => {
  beforeEach(() => {
    store.seed(
      baseProgramme({
        chatSessionId: CHAT_SESSION_ID,
        personaId: 'ReactorAIPersona',
        packages: [
          pkg({ state: 'running', dispatchId: 'dispatch-1', childInstanceId: 'child-1', prUrl: PR_URL }),
          pkg({ id: 'pkg-2', title: 'Package two', state: 'pending', dependsOn: ['pkg-1'] }),
        ],
      }),
    );
  });

  it('push report with a merge SHA emits one notification event and stamps succeededNotifiedAt', async () => {
    const report: any = await service.reportPackageOutcome({
      dispatchId: 'dispatch-1',
      status: 'completed',
      prUrl: PR_URL,
      mergedSha: MERGED_SHA,
    });

    expect(report.reported).toBe(true);
    expect(report.state).toBe('succeeded');

    expect(transportManager.sendEventToSession).toHaveBeenCalledTimes(1);
    const [sessionId, event] = (transportManager.sendEventToSession as any).mock.calls[0] as any[];

    expect(sessionId).toBe(CHAT_SESSION_ID);
    expect(event.type).toBe(StreamingEventType.NOTIFICATION);
    expect(event.type).toBe('notification');
    expect(event.sessionId).toBe(CHAT_SESSION_ID);
    expect(event.data).toMatchObject({
      programmeId: PROGRAMME_ID,
      programmeName: 'Chat notified programme',
      packageId: 'pkg-1',
      packageTitle: 'Package one',
      state: 'succeeded',
      prUrl: PR_URL,
      mergedSha: MERGED_SHA,
      programmeState: 'active',
    });
    expect(Number.isFinite(new Date(event.data.at).getTime())).toBe(true);

    const stored = store.snapshot(PROGRAMME_ID)!;
    expect(stored.packages[0].state).toBe('succeeded');
    expect(stored.packages[0].succeededNotifiedAt).toBeInstanceOf(Date);
  });

  it('push report with nothing to merge (no PR) also notifies', async () => {
    store.seed(
      baseProgramme({
        chatSessionId: CHAT_SESSION_ID,
        packages: [pkg({ state: 'running', dispatchId: 'dispatch-2', childInstanceId: 'child-2' })],
      }),
    );

    const report: any = await service.reportPackageOutcome({
      dispatchId: 'dispatch-2',
      status: 'completed',
    });

    expect(report.state).toBe('succeeded');
    expect(transportManager.sendEventToSession).toHaveBeenCalledTimes(1);
    const event = sessionEvents()[0];
    expect(event.data.packageId).toBe('pkg-1');
    expect(event.data.prUrl).toBeUndefined();
    expect(event.data.mergedSha).toBeUndefined();
  });

  it('a gh-verified merge of a running package notifies once', async () => {
    store.seed(
      baseProgramme({
        chatSessionId: CHAT_SESSION_ID,
        packages: [
          pkg({
            state: 'running',
            dispatchId: 'dispatch-1',
            childInstanceId: 'child-1',
            prUrl: PR_URL,
            status: 'awaiting_merge',
          }),
        ],
      }),
    );
    service.ghVerifier = jest.fn(async () => ({ kind: 'merged', mergedSha: MERGED_SHA, prUrl: PR_URL })) as any;

    await service.reconcile({ programmeId: PROGRAMME_ID });

    expect(transportManager.sendEventToSession).toHaveBeenCalledTimes(1);
    const event = sessionEvents()[0];
    expect(event.type).toBe('notification');
    expect(event.data).toMatchObject({
      packageId: 'pkg-1',
      state: 'succeeded',
      mergedSha: MERGED_SHA,
      prUrl: PR_URL,
    });
    // The event is emitted during `observePackages`, BEFORE the programme settles,
    // so `programmeState` is the state the programme was actually in at that
    // moment — the settle that follows must not be pre-announced.
    expect(event.data.programmeState).toBe('active');
    expect(store.snapshot(PROGRAMME_ID)!.state).toBe('completed');
    expect(store.snapshot(PROGRAMME_ID)!.packages[0].succeededNotifiedAt).toBeInstanceOf(Date);
  });

  it('a gh-verified merge of a FAILED package (disputed verdict) notifies once', async () => {
    store.seed(
      baseProgramme({
        chatSessionId: CHAT_SESSION_ID,
        packages: [
          pkg({
            state: 'failed',
            dispatchId: 'dispatch-1',
            childInstanceId: 'child-1',
            prUrl: PR_URL,
            status: 'blocked',
            mergeVerifications: 0,
          }),
        ],
      }),
    );
    service.ghVerifier = jest.fn(async () => ({ kind: 'merged', mergedSha: MERGED_SHA, prUrl: PR_URL })) as any;

    await service.reconcile({ programmeId: PROGRAMME_ID });

    expect(transportManager.sendEventToSession).toHaveBeenCalledTimes(1);
    expect(sessionEvents()[0].data.mergedSha).toBe(MERGED_SHA);
    expect(store.snapshot(PROGRAMME_ID)!.packages[0].state).toBe('succeeded');
  });

  it('an operator revive (rearmPackage) notifies once', async () => {
    store.seed(
      baseProgramme({
        chatSessionId: CHAT_SESSION_ID,
        packages: [pkg({ state: 'failed', dispatchId: 'dispatch-1', prUrl: PR_URL, lastError: 'parked' })],
      }),
    );

    const revived: any = await service.rearmPackage({
      programmeId: PROGRAMME_ID,
      packageId: 'pkg-1',
      mergedSha: MERGED_SHA,
      reason: 'PR merged after the verdict',
    });

    expect(revived.rearmed).toBe(true);
    expect(transportManager.sendEventToSession).toHaveBeenCalledTimes(1);
    const event = sessionEvents()[0];
    expect(event.data).toMatchObject({
      packageId: 'pkg-1',
      state: 'succeeded',
      mergedSha: MERGED_SHA,
      prUrl: PR_URL,
    });
    expect(store.snapshot(PROGRAMME_ID)!.packages[0].succeededNotifiedAt).toBeInstanceOf(Date);
  });
});

// ── 3. exactly once ──────────────────────────────────────────────────────────

describe('exactly one event per package success', () => {
  it('a repeated report for the same dispatch does not send a second event', async () => {
    store.seed(
      baseProgramme({
        chatSessionId: CHAT_SESSION_ID,
        packages: [pkg({ state: 'running', dispatchId: 'dispatch-1', prUrl: PR_URL })],
      }),
    );

    const first: any = await service.reportPackageOutcome({
      dispatchId: 'dispatch-1',
      status: 'completed',
      prUrl: PR_URL,
      mergedSha: MERGED_SHA,
    });
    const second: any = await service.reportPackageOutcome({
      dispatchId: 'dispatch-1',
      status: 'completed',
      prUrl: PR_URL,
      mergedSha: MERGED_SHA,
    });

    expect(first.reported).toBe(true);
    expect(second.reported).toBe(false);
    expect(transportManager.sendEventToSession).toHaveBeenCalledTimes(1);
  });

  it('repeat ticks do not re-send, and a second notifyPackage is refused by succeededNotifiedAt', async () => {
    store.seed(
      baseProgramme({
        chatSessionId: CHAT_SESSION_ID,
        packages: [
          pkg({
            state: 'running',
            dispatchId: 'dispatch-1',
            childInstanceId: 'child-1',
            prUrl: PR_URL,
            status: 'awaiting_merge',
          }),
          // Keeps the programme active after the first tick. A one-package
          // programme settles on its first tick, and a settled programme is
          // never claimed again (claimLease requires active/paused) — the
          // repeat ticks would come back `skipped` and would not re-observe
          // anything, which is the property this test exists to pin.
          pkg({ id: 'pkg-2', title: 'Package two', state: 'pending' }),
        ],
      }),
    );
    service.ghVerifier = jest.fn(async () => ({ kind: 'merged', mergedSha: MERGED_SHA, prUrl: PR_URL })) as any;

    // Driven with explicit tick options (the shared `tickOptions` helper) so the
    // three ticks are real ticks of the same live programme.
    const first: any = await service.tickProgramme(PROGRAMME_ID, tickOptions());
    const second: any = await service.tickProgramme(PROGRAMME_ID, tickOptions());
    const third: any = await service.tickProgramme(PROGRAMME_ID, tickOptions());

    expect(first.verified).toBe(1);
    expect(second.outcome).not.toBe('skipped');
    expect(third.outcome).not.toBe('skipped');
    expect(second.verified).toBe(0);
    expect(third.verified).toBe(0);

    expect(transportManager.sendEventToSession).toHaveBeenCalledTimes(1);

    // The belt-and-braces gate: calling the notify path directly for an already
    // announced package sends nothing.
    const stored = store.snapshot(PROGRAMME_ID)!;
    const outcome = await service.notifyPackage(
      stored as any,
      stored.packages[0] as any,
      'succeeded',
    );
    expect(outcome.channel).toBe('none');
    expect(transportManager.sendEventToSession).toHaveBeenCalledTimes(1);
  });

  it('two packages succeeding in the same programme each get exactly one event', async () => {
    store.seed(
      baseProgramme({
        chatSessionId: CHAT_SESSION_ID,
        packages: [
          pkg({ state: 'running', dispatchId: 'dispatch-1' }),
          pkg({ id: 'pkg-2', title: 'Package two', state: 'running', dispatchId: 'dispatch-2' }),
        ],
      }),
    );

    await service.reportPackageOutcome({ dispatchId: 'dispatch-1', status: 'completed' });
    await service.reportPackageOutcome({ dispatchId: 'dispatch-2', status: 'completed' });

    expect(transportManager.sendEventToSession).toHaveBeenCalledTimes(2);
    expect(sessionEvents().map((event) => event.data.packageId)).toEqual(['pkg-1', 'pkg-2']);
  });
});

// ── 4. no session, and only best-effort ──────────────────────────────────────

describe('a programme without a chat session emits nothing', () => {
  it('reports success through the Task and communicator, but sends no session event', async () => {
    store.seed(
      baseProgramme({
        packages: [pkg({ state: 'running', dispatchId: 'dispatch-1', prUrl: PR_URL })],
      }),
    );

    const report: any = await service.reportPackageOutcome({
      dispatchId: 'dispatch-1',
      status: 'completed',
      prUrl: PR_URL,
      mergedSha: MERGED_SHA,
    });

    expect(report.state).toBe('succeeded');
    expect(transportManager.sendEventToSession).not.toHaveBeenCalled();
    // AC5: the durable channels are unchanged.
    expect(communicator.send).toHaveBeenCalledTimes(1);
    expect((communicator.send.mock.calls[0][0] as any).metadata.event).toBe('succeeded');
    expect(mockTaskSave).toHaveBeenCalledTimes(1);
    expect(mockTaskDocuments[0].workflowStatus).toBe('complete');
    expect(store.snapshot(PROGRAMME_ID)!.packages[0].succeededNotifiedAt).toBeInstanceOf(Date);
  });

  it('a linked programme still sends the Task and the email exactly as before', async () => {
    store.seed(
      baseProgramme({
        chatSessionId: CHAT_SESSION_ID,
        packages: [pkg({ state: 'running', dispatchId: 'dispatch-1', prUrl: PR_URL })],
      }),
    );

    await service.reportPackageOutcome({
      dispatchId: 'dispatch-1',
      status: 'completed',
      prUrl: PR_URL,
      mergedSha: MERGED_SHA,
    });

    expect(communicator.send).toHaveBeenCalledTimes(1);
    const payload = communicator.send.mock.calls[0][0] as any;
    expect(payload.metadata).toMatchObject({
      source: 'reactor.WorkflowProgramme',
      programmeId: PROGRAMME_ID,
      event: 'succeeded',
      packageId: 'pkg-1',
    });
    // The message names the programme, the package, the merge and what is left.
    expect(payload.content.subject).toBe('Programme "Chat notified programme" — package pkg-1 succeeded');
    expect(payload.content.text).toContain('Package: pkg-1 — Package one');
    expect(payload.content.text).toContain(MERGED_SHA.slice(0, 7));
    expect(payload.content.text).toContain(`Pull request: ${PR_URL}`);
    expect(payload.content.text).toContain('Still open:');
    expect(mockTaskSave).toHaveBeenCalledTimes(1);
  });
});

describe('the session push is best-effort', () => {
  it('a throwing bridge is logged and the transition and Task still succeed', async () => {
    store.seed(
      baseProgramme({
        chatSessionId: CHAT_SESSION_ID,
        packages: [pkg({ state: 'running', dispatchId: 'dispatch-1', prUrl: PR_URL })],
      }),
    );
    transportManager.sendEventToSession = jest.fn(async () => {
      throw new Error('redis channel closed');
    });

    const report: any = await service.reportPackageOutcome({
      dispatchId: 'dispatch-1',
      status: 'completed',
      prUrl: PR_URL,
      mergedSha: MERGED_SHA,
    });

    expect(report.reported).toBe(true);
    expect(report.state).toBe('succeeded');
    expect(mockTaskSave).toHaveBeenCalledTimes(1);
    expect(store.snapshot(PROGRAMME_ID)!.packages[0].succeededNotifiedAt).toBeInstanceOf(Date);

    const logged = (service.context as any).log.mock.calls.map((call: any[]) => String(call[0]));
    expect(logged.join(' | ')).toContain('could not push the package notification onto the chat session');
  });

  it('a throwing bridge does not fail the tick', async () => {
    store.seed(
      baseProgramme({
        chatSessionId: CHAT_SESSION_ID,
        packages: [
          pkg({
            state: 'running',
            dispatchId: 'dispatch-1',
            childInstanceId: 'child-1',
            prUrl: PR_URL,
            status: 'awaiting_merge',
          }),
        ],
      }),
    );
    service.ghVerifier = jest.fn(async () => ({ kind: 'merged', mergedSha: MERGED_SHA, prUrl: PR_URL })) as any;
    transportManager.sendEventToSession = jest.fn(async () => {
      throw new Error('transport gone');
    });

    const result: any = await service.reconcile({ programmeId: PROGRAMME_ID });

    expect(result.errors).toBe(0);
    expect(result.settled).toBe(1);
    expect(store.snapshot(PROGRAMME_ID)!.state).toBe('completed');
    expect(store.snapshot(PROGRAMME_ID)!.packages[0].state).toBe('succeeded');
  });

  it('a missing transport manager is logged and never thrown', async () => {
    store.seed(
      baseProgramme({
        chatSessionId: CHAT_SESSION_ID,
        packages: [pkg({ state: 'running', dispatchId: 'dispatch-1' })],
      }),
    );
    service.context = buildContext(
      { _id: ownerId, email: 'owner@example.com', roles: ['USER'] },
      {
        getService: (id: string) => {
          if (id === COMMUNICATOR_SERVICE_ID) return communicator;
          if (id === WORKFLOW_SERVICE_ID) return workflowService;
          return null; // no reactor.StreamingTransportManager@1.0.0 in this deployment
        },
      },
    );

    const report: any = await service.reportPackageOutcome({
      dispatchId: 'dispatch-1',
      status: 'completed',
    });

    expect(report.reported).toBe(true);
    const logged = (service.context as any).log.mock.calls.map((call: any[]) => String(call[0]));
    expect(logged.join(' | ')).toContain('no streaming transport manager');
  });
});

// ── 5. the event surface itself ──────────────────────────────────────────────

describe('the notification event type and factory', () => {
  it('exposes a `notification` streaming event type', () => {
    expect(StreamingEventType.NOTIFICATION).toBe('notification');
  });

  it('builds the event with the documented payload shape', () => {
    const event = StreamingEventFactory.createProgrammeNotificationEvent(
      {
        programmeId: 'p1',
        programmeName: 'Probe',
        packageId: 'pkg-1',
        packageTitle: 'Package one',
        state: 'succeeded',
        prUrl: PR_URL,
        mergedSha: MERGED_SHA,
        programmeState: 'active',
        at: '2027-01-01T00:00:00.000Z',
      },
      { sessionId: CHAT_SESSION_ID },
    );

    expect(event.type).toBe(StreamingEventType.NOTIFICATION);
    expect(event.sessionId).toBe(CHAT_SESSION_ID);
    expect(event.timestamp).toBeInstanceOf(Date);
    expect(event.data).toMatchObject({
      programmeId: 'p1',
      packageId: 'pkg-1',
      state: 'succeeded',
      mergedSha: MERGED_SHA,
      at: '2027-01-01T00:00:00.000Z',
    });
  });
});
