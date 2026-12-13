import Reactory from '@reactorynet/reactory-core';
import { service } from '@reactory/server-core/application/decorators/service';
import { ITrackerDescriptor, ITrackerResult, TrackerRunOutcome, TrackerTransitionTarget } from './types';

export const SUPPORT_SERVICE_ID = 'core.ReactorySupportWorkflowService@1.0.0';

/**
 * Support statuses for the semantic targets the support pipeline has always set.
 * `core.ProcessAITicket` only ever moved a ticket to `in_progress` and `resolved`;
 * the other targets have no support status and are reported as skipped.
 */
const SUPPORT_STATUS_BY_TARGET: Readonly<Partial<Record<TrackerTransitionTarget, string>>> = Object.freeze({
  inProgress: 'in_progress',
  done: 'resolved',
});

/**
 * The notification event `core.ProcessAITicket` raised for each kind of ending:
 * `ticket.resolved` for a merge, `ticket.comment.added` after a blocked or failed
 * run's comment. Endings it never notified for stay silent.
 */
const NOTIFY_EVENT_BY_OUTCOME: Readonly<Partial<Record<TrackerRunOutcome, string>>> = Object.freeze({
  merged: 'ticket.resolved',
  blocked: 'ticket.comment.added',
  failed: 'ticket.comment.added',
});

const text = (value: unknown): string => {
  const trimmed = String(value == null ? '' : value).trim();
  return trimmed === 'undefined' || trimmed === 'null' || trimmed.includes('$' + '{') ? '' : trimmed;
};

const message = (error: unknown): string => String(error instanceof Error ? error.message : error).slice(0, 300);

type Call = { tracker?: ITrackerDescriptor; [key: string]: unknown };

/**
 * `reactor.SupportTrackerAdapter@1.0.0` — the tracker adapter for support tickets,
 * over `core.ReactorySupportWorkflowService@1.0.0`. Reached only through
 * `reactor.TrackerAdapterRouter@1.0.0` (kind `support`).
 *
 * Delivery is what the support service already offers: comments are
 * at-least-once with no dedupe, and the support desk keeps no run store, so
 * `recordRunState` is a recorded no-op.
 */
@service({
  id: 'reactor.SupportTrackerAdapter@1.0.0',
  nameSpace: 'reactor',
  name: 'SupportTrackerAdapter',
  version: '1.0.0',
  description: 'Tracker adapter for support tickets, used by the shared AI engineering child through the tracker router.',
  serviceType: 'workflow',
})
class SupportTrackerAdapter {
  context: Reactory.Server.IReactoryContext;

  constructor(_props: Reactory.Service.IReactoryServiceProps, context: Reactory.Server.IReactoryContext) {
    this.context = context;
  }

  async addRunComment(input: Call = {}): Promise<ITrackerResult> {
    const ticketId = ticketIdOf(input.tracker);
    if (!ticketId) return { ok: false, error: 'ticket_id_required' };
    const body = text(input.body);
    if (!body) return { ok: false, error: 'body_required' };
    const support = this.support();
    if (!support) return { ok: false, error: 'support_service_unavailable' };
    try {
      const ticket = await support.addComment({ ticketId, comment: body });
      return ticket ? { ok: true } : { ok: false, error: 'ticket_not_found' };
    } catch (error) {
      return { ok: false, error: message(error) };
    }
  }

  async transitionRun(input: Call = {}): Promise<ITrackerResult> {
    const ticketId = ticketIdOf(input.tracker);
    if (!ticketId) return { ok: false, error: 'ticket_id_required' };
    const target = text(input.target) as TrackerTransitionTarget;
    if (!['inProgress', 'inReview', 'blocked', 'done', 'reopened'].includes(target)) {
      return { ok: false, error: 'unknown_target' };
    }
    const status = SUPPORT_STATUS_BY_TARGET[target];
    if (!status) return { ok: true, skipped: true };
    const support = this.support();
    if (!support) return { ok: false, error: 'support_service_unavailable' };
    try {
      const comment = text(input.comment);
      const ticket = await support.updateStatus({ ticketId, status, ...(comment ? { comment } : {}) });
      return { ok: true, toStatus: ticket?.status ?? status };
    } catch (error) {
      return { ok: false, error: message(error) };
    }
  }

  async recordRunState(input: Call = {}): Promise<ITrackerResult> {
    if (!ticketIdOf(input.tracker)) return { ok: false, error: 'ticket_id_required' };
    return { ok: true, skipped: true };
  }

  /** The ticket's assignee, as a Reactory user id (never an email for `user_activity`). */
  async resolveTaskAssignee(input: Call = {}): Promise<ITrackerResult> {
    const ticketId = ticketIdOf(input.tracker);
    if (!ticketId) return { ok: false, error: 'ticket_id_required' };
    const support = this.support();
    if (!support) return { ok: false, error: 'support_service_unavailable' };
    try {
      const ticket = await support.loadTicket({ id: ticketId });
      if (!ticket) return { ok: false, error: 'ticket_not_found' };
      if (!ticket.assignedTo) return { ok: false, error: 'identity_unresolved' };
      return {
        ok: true,
        reactoryUserId: String(ticket.assignedTo),
        ...(ticket.assignedToEmail ? { email: String(ticket.assignedToEmail) } : {}),
      };
    } catch (error) {
      return { ok: false, error: message(error) };
    }
  }

  async completeRun(input: Call = {}): Promise<ITrackerResult> {
    const ticketId = ticketIdOf(input.tracker);
    if (!ticketId) return { ok: false, error: 'ticket_id_required' };
    const outcome = text(input.outcome) as TrackerRunOutcome;
    if (!['merged', 'awaiting_human', 'blocked', 'failed', 'cancelled'].includes(outcome)) {
      return { ok: false, error: 'unknown_outcome' };
    }
    const support = this.support();
    if (!support) return { ok: false, error: 'support_service_unavailable' };
    try {
      // The merge is the one ending whose detail the child does not comment itself:
      // its `done` transition carries no comment, so the summary is the record.
      const summary = text(input.summary);
      if (outcome === 'merged' && summary) await support.addComment({ ticketId, comment: summary });

      const event = NOTIFY_EVENT_BY_OUTCOME[outcome];
      if (!event) return { ok: true, notified: false };
      const extra: Record<string, string> = { outcome };
      ['prUrl', 'branch', 'mergeSha', 'reason'].forEach((key) => {
        const value = text(input[key]);
        if (value) extra[key] = value;
      });
      const notified = await support.notify({ event, ticketId, extra });
      return { ok: true, notified: !!notified?.queued };
    } catch (error) {
      return { ok: false, error: message(error) };
    }
  }

  private support(): any {
    try {
      return this.context?.getService?.(SUPPORT_SERVICE_ID) || null;
    } catch {
      return null;
    }
  }
}

function ticketIdOf(tracker: ITrackerDescriptor | undefined): string {
  if (!tracker || tracker.kind !== 'support') return '';
  return text(tracker.ticketId);
}

export default SupportTrackerAdapter;
