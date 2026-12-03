/**
 * Tracker-neutral types for the shared AI engineering child
 * `reactor.ProcessAIWorkItem@1.0.0` and its tracker router (reactory-atlassian
 * spec §10 and §12).
 *
 * The child never names a tracker service. `ITrackerDescriptor.kind` selects an
 * adapter inside `reactor.TrackerAdapterRouter@1.0.0`, which owns the only
 * `kind → service id` map (see TrackerAdapterRouter.ts).
 */

/** The router's public surface. Exactly these methods, nothing else (§12.1). */
export const TRACKER_ADAPTER_METHODS = [
  'addRunComment',
  'transitionRun',
  'recordRunState',
  'resolveTaskAssignee',
  'completeRun',
] as const;

export type TrackerAdapterMethod = (typeof TRACKER_ADAPTER_METHODS)[number];

/** Tracker kinds the child input may declare. `generic` has no adapter in v1. */
export type TrackerKind = 'jira' | 'support' | 'generic';

/** The closed event vocabulary (§12.2). */
export const TRACKER_EVENTS = [
  'run_claimed',
  'run_started',
  'worktree_warning',
  'baseline_blocked',
  'engineer_commit_recovered',
  'review_unavailable',
  'review_findings_unreadable',
  'work_accepted',
  'publish_blocked',
  'pr_opened',
  'pr_non_blocking_publication',
  'post_publish_blocked',
  'approval_requested',
  'pr_approved',
  'pr_declined',
  'merge_timeout',
  'pr_merged',
  'pr_closed',
  'pr_state_unreadable',
  'run_failed',
  'run_cancelled',
] as const;

export type TrackerEvent = (typeof TRACKER_EVENTS)[number];

export type TrackerTransitionTarget = 'inProgress' | 'inReview' | 'blocked' | 'done' | 'reopened';

export type TrackerRunOutcome = 'merged' | 'awaiting_human' | 'blocked' | 'failed' | 'cancelled';

export interface ITrackerDescriptor {
  kind: TrackerKind;
  runId: string;
  commentPolicy?: 'all' | 'milestones' | 'terminal' | 'none';
  /** Jira source reference: `{ site, settingKey? }`. Opaque to the router. */
  source?: Record<string, unknown>;
  issueId?: string;
  issueKey?: string;
  issueUrl?: string;
  ticketId?: string;
  ticketReference?: string;
}

/** Every adapter call carries the descriptor; the rest is method-specific. */
export interface ITrackerCall {
  tracker: ITrackerDescriptor;
  [key: string]: unknown;
}

export interface ITrackerResult {
  ok: boolean;
  error?: string;
  [key: string]: unknown;
}

/** A support-desk ticket as the shared child consumes it. */
export interface ISupportWorkItem {
  schemaVersion: 1;
  source: { kind: 'support'; ticketId: string; reference: string; url?: string };
  summary: string;
  description: string;
  requestType?: string;
  priority?: string;
  status?: string;
}

/** A work item from a source with no dedicated shape. No adapter exists for it in v1. */
export interface IGenericWorkItem {
  schemaVersion: 1;
  source: { kind: 'generic'; id: string; reference: string; url?: string };
  summary: string;
  description: string;
  workType?: string;
  priority?: string;
  status?: string;
}
