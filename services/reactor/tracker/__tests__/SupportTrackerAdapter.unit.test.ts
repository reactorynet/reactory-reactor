/**
 * reactor.SupportTrackerAdapter@1.0.0 — see SupportTrackerAdapter_plan.md.
 */
import * as fs from 'fs';
import * as path from 'path';
import SupportTrackerAdapter, { SUPPORT_SERVICE_ID } from '../SupportTrackerAdapter';
import { ITrackerDescriptor, TRACKER_ADAPTER_METHODS } from '../types';

const tracker: ITrackerDescriptor = { kind: 'support', runId: 'run-1', ticketId: 'ticket-1', ticketReference: 'SUP-1' };

const makeSupport = () => ({
  addComment: jest.fn().mockResolvedValue({ id: 'ticket-1' }),
  updateStatus: jest.fn().mockImplementation(async ({ status }: { status: string }) => ({ id: 'ticket-1', status })),
  loadTicket: jest.fn().mockResolvedValue({ id: 'ticket-1', assignedTo: '64b7f0c2a1b2c3d4e5f60718', assignedToEmail: 'owner@example.com' }),
  notify: jest.fn().mockResolvedValue({ queued: true }),
});

const makeAdapter = (support: any = makeSupport()) => {
  const context = { getService: jest.fn((id: string) => (id === SUPPORT_SERVICE_ID ? support : null)) } as any;
  return { adapter: new SupportTrackerAdapter({} as any, context), support, context };
};

describe('SupportTrackerAdapter surface', () => {
  it('implements the five tracker methods', () => {
    const proto = SupportTrackerAdapter.prototype as any;
    const callable = Object.getOwnPropertyNames(proto).filter(
      (n) => n !== 'constructor' && n !== 'support' && typeof proto[n] === 'function',
    );
    expect(callable.sort()).toEqual([...TRACKER_ADAPTER_METHODS].sort());
  });

  it.each(TRACKER_ADAPTER_METHODS.map((m) => [m]))('%s refuses a non-support or ticketless descriptor', async (method) => {
    const { adapter, support } = makeAdapter();
    await expect((adapter as any)[method]({ tracker: { kind: 'jira', runId: 'r', ticketId: 't' } })).resolves.toEqual({
      ok: false,
      error: 'ticket_id_required',
    });
    await expect((adapter as any)[method]({ tracker: { kind: 'support', runId: 'r', ticketId: '${steps.x}' } })).resolves.toEqual({
      ok: false,
      error: 'ticket_id_required',
    });
    await expect((adapter as any)[method]({})).resolves.toEqual({ ok: false, error: 'ticket_id_required' });
    Object.values(support).forEach((fn: any) => expect(fn).not.toHaveBeenCalled());
  });

  it('has no reactory-atlassian dependency', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '..', 'SupportTrackerAdapter.ts'), 'utf8');
    expect(source).not.toMatch(/atlassian|jira/i);
  });
});

describe('SupportTrackerAdapter.addRunComment', () => {
  it('appends the body to the ticket', async () => {
    const { adapter, support } = makeAdapter();
    await expect(adapter.addRunComment({ tracker, event: 'pr_opened', body: 'PR opened', dedupeKey: 'run-1:pr_opened:x' })).resolves.toEqual({ ok: true });
    expect(support.addComment).toHaveBeenCalledWith({ ticketId: 'ticket-1', comment: 'PR opened' });
  });

  it('refuses an empty body and reports a missing ticket', async () => {
    const { adapter, support } = makeAdapter();
    await expect(adapter.addRunComment({ tracker, body: '  ' })).resolves.toEqual({ ok: false, error: 'body_required' });
    support.addComment.mockResolvedValueOnce(null);
    await expect(adapter.addRunComment({ tracker, body: 'x' })).resolves.toEqual({ ok: false, error: 'ticket_not_found' });
  });

  it('turns a throwing support service into a result', async () => {
    const support = makeSupport();
    support.addComment.mockRejectedValue(new Error('db down'));
    const { adapter } = makeAdapter(support);
    await expect(adapter.addRunComment({ tracker, body: 'x' })).resolves.toEqual({ ok: false, error: 'db down' });
  });

  it('reports an unavailable support service', async () => {
    const adapter = new SupportTrackerAdapter({} as any, { getService: (): null => null } as any);
    await expect(adapter.addRunComment({ tracker, body: 'x' })).resolves.toEqual({ ok: false, error: 'support_service_unavailable' });
  });
});

describe('SupportTrackerAdapter.transitionRun', () => {
  it.each([
    ['inProgress', 'in_progress'],
    ['done', 'resolved'],
  ])('moves %s to the %s support status', async (target, status) => {
    const { adapter, support } = makeAdapter();
    await expect(adapter.transitionRun({ tracker, target, comment: 'note', dedupeKey: 'k' })).resolves.toEqual({ ok: true, toStatus: status });
    expect(support.updateStatus).toHaveBeenCalledWith({ ticketId: 'ticket-1', status, comment: 'note' });
  });

  it('omits an absent comment', async () => {
    const { adapter, support } = makeAdapter();
    await adapter.transitionRun({ tracker, target: 'done', dedupeKey: 'k' });
    expect(support.updateStatus).toHaveBeenCalledWith({ ticketId: 'ticket-1', status: 'resolved' });
  });

  it.each([['inReview'], ['blocked'], ['reopened']])('skips %s, which has no support status', async (target) => {
    const { adapter, support } = makeAdapter();
    await expect(adapter.transitionRun({ tracker, target })).resolves.toEqual({ ok: true, skipped: true });
    expect(support.updateStatus).not.toHaveBeenCalled();
  });

  it('refuses an unknown target and reports a refused status change', async () => {
    const support = makeSupport();
    const { adapter } = makeAdapter(support);
    await expect(adapter.transitionRun({ tracker, target: 'closed' })).resolves.toEqual({ ok: false, error: 'unknown_target' });
    support.updateStatus.mockRejectedValue(new Error('updateStatus: resolved -> in_progress is outside the documented lifecycle'));
    const result = await adapter.transitionRun({ tracker, target: 'inProgress' });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('outside the documented lifecycle');
  });
});

describe('SupportTrackerAdapter.recordRunState and resolveTaskAssignee', () => {
  it('records run state as a no-op', async () => {
    const { adapter, support } = makeAdapter();
    await expect(adapter.recordRunState({ tracker, state: 'running', runId: 'run-1' })).resolves.toEqual({ ok: true, skipped: true });
    Object.values(support).forEach((fn: any) => expect(fn).not.toHaveBeenCalled());
  });

  it('returns the assignee as a Reactory user id', async () => {
    const { adapter, support } = makeAdapter();
    await expect(adapter.resolveTaskAssignee({ tracker, purpose: 'approval' })).resolves.toEqual({
      ok: true,
      reactoryUserId: '64b7f0c2a1b2c3d4e5f60718',
      email: 'owner@example.com',
    });
    expect(support.loadTicket).toHaveBeenCalledWith({ id: 'ticket-1' });
  });

  it('refuses an unassigned or missing ticket', async () => {
    const support = makeSupport();
    const { adapter } = makeAdapter(support);
    support.loadTicket.mockResolvedValueOnce({ id: 'ticket-1', assignedTo: null });
    await expect(adapter.resolveTaskAssignee({ tracker })).resolves.toEqual({ ok: false, error: 'identity_unresolved' });
    support.loadTicket.mockResolvedValueOnce(null);
    await expect(adapter.resolveTaskAssignee({ tracker })).resolves.toEqual({ ok: false, error: 'ticket_not_found' });
  });
});

describe('SupportTrackerAdapter.completeRun', () => {
  it('records a merge as a comment and a ticket.resolved notification', async () => {
    const { adapter, support } = makeAdapter();
    const result = await adapter.completeRun({
      tracker,
      outcome: 'merged',
      summary: 'Pull request merged.',
      prUrl: 'https://github.com/example/repo/pull/9',
      mergeSha: 'a'.repeat(40),
      branch: '${steps.readBranch.outputs.stdout}',
      runId: 'run-1',
    });
    expect(result).toEqual({ ok: true, notified: true });
    expect(support.addComment).toHaveBeenCalledWith({ ticketId: 'ticket-1', comment: 'Pull request merged.' });
    expect(support.notify).toHaveBeenCalledWith({
      event: 'ticket.resolved',
      ticketId: 'ticket-1',
      extra: { outcome: 'merged', prUrl: 'https://github.com/example/repo/pull/9', mergeSha: 'a'.repeat(40) },
    });
  });

  it.each([['blocked'], ['failed']])('notifies ticket.comment.added for %s without a second comment', async (outcome) => {
    const { adapter, support } = makeAdapter();
    await expect(adapter.completeRun({ tracker, outcome, summary: 'detail', reason: 'publish_blocked' })).resolves.toEqual({ ok: true, notified: true });
    expect(support.addComment).not.toHaveBeenCalled();
    expect(support.notify).toHaveBeenCalledWith({
      event: 'ticket.comment.added',
      ticketId: 'ticket-1',
      extra: { outcome, reason: 'publish_blocked' },
    });
  });

  it.each([['awaiting_human'], ['cancelled']])('raises no notification for %s', async (outcome) => {
    const { adapter, support } = makeAdapter();
    await expect(adapter.completeRun({ tracker, outcome, summary: 'x' })).resolves.toEqual({ ok: true, notified: false });
    expect(support.notify).not.toHaveBeenCalled();
    expect(support.addComment).not.toHaveBeenCalled();
  });

  it('refuses an unknown outcome and reports a throwing notifier', async () => {
    const support = makeSupport();
    const { adapter } = makeAdapter(support);
    await expect(adapter.completeRun({ tracker, outcome: 'done' })).resolves.toEqual({ ok: false, error: 'unknown_outcome' });
    support.notify.mockRejectedValue(new Error('queue down'));
    await expect(adapter.completeRun({ tracker, outcome: 'failed' })).resolves.toEqual({ ok: false, error: 'queue down' });
  });
});
