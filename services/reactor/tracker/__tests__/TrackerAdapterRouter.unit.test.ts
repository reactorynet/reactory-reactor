/**
 * reactor.TrackerAdapterRouter@1.0.0 — see TrackerAdapterRouter_plan.md.
 */
import TrackerAdapterRouter, {
  TRACKER_ADAPTERS,
  adapterServiceIdFor,
  parseTrackerDescriptor,
} from '../TrackerAdapterRouter';
import { TRACKER_ADAPTER_METHODS } from '../types';

const JIRA_SERVICE = 'atlassian.JiraWorkflowService@1.0.0';
const SUPPORT_SERVICE = 'reactor.SupportTrackerAdapter@1.0.0';

const jiraTracker = {
  kind: 'jira',
  runId: 'jira-abc123-eng-7-1',
  commentPolicy: 'milestones',
  source: { site: 'example.atlassian.net' },
  issueKey: 'ENG-7',
};

type Adapter = Record<string, jest.Mock>;

const makeAdapter = (result: any = { ok: true }): Adapter => {
  const adapter: Adapter = {};
  TRACKER_ADAPTER_METHODS.forEach((method) => {
    adapter[method] = jest.fn().mockResolvedValue(result);
  });
  return adapter;
};

const makeContext = (services: Record<string, any>) => {
  const log = jest.fn();
  const getService = jest.fn((id: string) => services[id]);
  return { context: { getService, log } as any, getService, log };
};

const makeRouter = (services: Record<string, any>) => {
  const harness = makeContext(services);
  const router = new TrackerAdapterRouter({} as any, harness.context);
  return { router, ...harness };
};

describe('TrackerAdapterRouter surface', () => {
  it('exposes exactly the five tracker adapter methods', () => {
    const proto = TrackerAdapterRouter.prototype as any;
    const names = Object.getOwnPropertyNames(proto).filter((name) => name !== 'constructor');
    const callable = names.filter((name) => typeof proto[name] === 'function');
    expect(callable.sort()).toEqual([...TRACKER_ADAPTER_METHODS].sort());
    // The only non-callable prototype members are the @service decorator's definition.
    expect(names.filter((name) => typeof proto[name] !== 'function').sort()).toEqual(['COMPONENT_DEFINITION', 'reactory']);
  });

  it('declares the reactor.TrackerAdapterRouter@1.0.0 identity', () => {
    expect((TrackerAdapterRouter as any).reactory.id).toBe('reactor.TrackerAdapterRouter@1.0.0');
  });

  it('holds a frozen jira/support map and nothing else', () => {
    expect(Object.isFrozen(TRACKER_ADAPTERS)).toBe(true);
    expect({ ...TRACKER_ADAPTERS }).toEqual({ jira: JIRA_SERVICE, support: SUPPORT_SERVICE });
  });
});

describe('TrackerAdapterRouter forwarding', () => {
  it.each(TRACKER_ADAPTER_METHODS.map((m) => [m]))('%s forwards one params object to the same-named adapter method', async (method) => {
    const adapterResult = { ok: true, commentId: '10042', extra: { nested: true } };
    const jira = makeAdapter(adapterResult);
    const { router, getService } = makeRouter({ [JIRA_SERVICE]: jira });
    const params = { tracker: jiraTracker, event: 'pr_opened', body: 'text', dedupeKey: `${jiraTracker.runId}:pr_opened:x`, n: '3' };

    const result = await (router as any)[method](params);

    expect(getService).toHaveBeenCalledWith(JIRA_SERVICE);
    expect(jira[method]).toHaveBeenCalledTimes(1);
    expect(jira[method].mock.calls[0]).toHaveLength(1);
    expect(jira[method].mock.calls[0][0]).toEqual(params);
    expect(result).toBe(adapterResult);
    TRACKER_ADAPTER_METHODS.filter((m) => m !== method).forEach((other) => expect(jira[other]).not.toHaveBeenCalled());
  });

  it('parses a tracker delivered as JSON text and leaves every other key untouched', async () => {
    const jira = makeAdapter();
    const { router } = makeRouter({ [JIRA_SERVICE]: jira });

    await router.transitionRun({ tracker: JSON.stringify(jiraTracker), target: 'inProgress', dedupeKey: 'k', comment: '${not.a.template}' });

    expect(jira.transitionRun).toHaveBeenCalledWith({
      tracker: jiraTracker,
      target: 'inProgress',
      dedupeKey: 'k',
      comment: '${not.a.template}',
    });
  });

  it('routes the support kind to the support adapter', async () => {
    const support = makeAdapter({ ok: true, skipped: true });
    const jira = makeAdapter();
    const { router } = makeRouter({ [SUPPORT_SERVICE]: support, [JIRA_SERVICE]: jira });

    const result = await router.recordRunState({ tracker: { kind: 'support', runId: 'r1', ticketId: 't1' }, state: 'running' });

    expect(result).toEqual({ ok: true, skipped: true });
    expect(support.recordRunState).toHaveBeenCalledTimes(1);
    expect(jira.recordRunState).not.toHaveBeenCalled();
  });
});

describe('TrackerAdapterRouter refusals', () => {
  it.each([['generic'], ['github'], ['__proto__'], ['constructor'], ['toString'], ['hasOwnProperty'], ['JIRA']])(
    'refuses kind %s as unknown_tracker without resolving a service',
    async (kind) => {
      const { router, getService } = makeRouter({ [JIRA_SERVICE]: makeAdapter() });
      await expect(router.addRunComment({ tracker: { kind, runId: 'r' } })).resolves.toEqual({ ok: false, error: 'unknown_tracker' });
      expect(getService).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['the jira adapter id', JIRA_SERVICE],
    ['another service', 'core.ReactoryFileService@1.0.0'],
    ['undefined', undefined],
  ])('refuses a descriptor whose serviceId is %s', async (_label, serviceId) => {
    const jira = makeAdapter();
    const { router, getService } = makeRouter({ [JIRA_SERVICE]: jira });
    const result = await router.completeRun({ tracker: { ...jiraTracker, serviceId }, outcome: 'failed' });
    expect(result).toEqual({ ok: false, error: 'tracker_service_id_forbidden' });
    expect(getService).not.toHaveBeenCalled();
  });

  it('refuses a serviceId carried in JSON text too', async () => {
    const { router } = makeRouter({ [JIRA_SERVICE]: makeAdapter() });
    const tracker = JSON.stringify({ ...jiraTracker, serviceId: 'core.ReactorySupportWorkflowService@1.0.0' });
    await expect(router.addRunComment({ tracker })).resolves.toEqual({ ok: false, error: 'tracker_service_id_forbidden' });
  });

  it.each([
    ['missing', undefined],
    ['an unresolved template', '${input.tracker}'],
    ['malformed JSON', '{"kind":'],
    ['an array', [jiraTracker]],
    ['a number', 7],
    ['an object without kind', { runId: 'r' }],
    ['an object with a blank kind', { kind: '  ', runId: 'r' }],
    ['JSON text for an array', '[]'],
  ])('refuses a tracker that is %s as invalid_tracker', async (_label, tracker) => {
    const { router, getService } = makeRouter({ [JIRA_SERVICE]: makeAdapter() });
    await expect(router.transitionRun({ tracker, target: 'inProgress' })).resolves.toEqual({ ok: false, error: 'invalid_tracker' });
    expect(getService).not.toHaveBeenCalled();
  });

  it.each([[undefined], [null], ['text'], [[{ tracker: jiraTracker }]]])('refuses params %p as invalid_params', async (params) => {
    const { router } = makeRouter({ [JIRA_SERVICE]: makeAdapter() });
    await expect((router as any).resolveTaskAssignee(params)).resolves.toEqual({ ok: false, error: 'invalid_params' });
  });

  it('reports adapter_unavailable when the adapter is not registered', async () => {
    const { router } = makeRouter({});
    await expect(router.addRunComment({ tracker: jiraTracker })).resolves.toEqual({ ok: false, error: 'adapter_unavailable' });
  });

  it('reports adapter_unavailable when the adapter lacks the method', async () => {
    const { router } = makeRouter({ [JIRA_SERVICE]: { addRunComment: jest.fn() } });
    await expect(router.completeRun({ tracker: jiraTracker })).resolves.toEqual({ ok: false, error: 'adapter_unavailable' });
  });

  it('reports adapter_unavailable when getService throws', async () => {
    const context = { getService: () => { throw new Error('boom'); }, log: jest.fn() } as any;
    const router = new TrackerAdapterRouter({} as any, context);
    await expect(router.addRunComment({ tracker: jiraTracker })).resolves.toEqual({ ok: false, error: 'adapter_unavailable' });
  });

  it('turns an adapter exception into a bounded adapter_error and never throws', async () => {
    const jira = makeAdapter();
    jira.transitionRun.mockRejectedValue(new Error('x'.repeat(1000)));
    const { router } = makeRouter({ [JIRA_SERVICE]: jira });

    const result: any = await router.transitionRun({ tracker: jiraTracker, target: 'inProgress' });

    expect(result.ok).toBe(false);
    expect(result.error).toBe('adapter_error');
    expect(result.message.length).toBeLessThanOrEqual(301);
  });

  it('refuses a non-object adapter result', async () => {
    const jira = makeAdapter(null);
    const { router } = makeRouter({ [JIRA_SERVICE]: jira });
    await expect(router.addRunComment({ tracker: jiraTracker })).resolves.toEqual({ ok: false, error: 'adapter_invalid_result' });
  });

  it('never logs the descriptor contents', async () => {
    const { router, log } = makeRouter({});
    await router.addRunComment({ tracker: { kind: 'jira', runId: 'secret-run-id', source: { site: 'private.example' } } });
    await router.addRunComment({ tracker: { kind: 'nope', runId: 'secret-run-id' } });
    const logged = JSON.stringify(log.mock.calls);
    expect(log).toHaveBeenCalled();
    expect(logged).not.toContain('secret-run-id');
    expect(logged).not.toContain('private.example');
  });
});

describe('TrackerAdapterRouter helpers', () => {
  it('parses descriptors without mutating the input', () => {
    const input = { ...jiraTracker };
    const parsed = parseTrackerDescriptor(input);
    expect(parsed).toEqual({ tracker: input });
    expect(input).toEqual(jiraTracker);
  });

  it('looks up own keys only', () => {
    expect(adapterServiceIdFor('jira')).toBe(JIRA_SERVICE);
    expect(adapterServiceIdFor('support')).toBe(SUPPORT_SERVICE);
    expect(adapterServiceIdFor('__proto__')).toBeNull();
    expect(adapterServiceIdFor('valueOf')).toBeNull();
  });
});
