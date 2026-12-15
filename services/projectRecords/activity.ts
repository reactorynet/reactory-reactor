/**
 * Figures computed from project records. Pure: callers load the records.
 *
 * "Not reported" and "none" are different answers. A kind nobody has ever
 * reported for a project is null; a kind that is reported but had nothing in
 * the window is zero.
 */
import type { ActivityWindow } from '../projectMetrics/gitActivity';
import type { RecordKind } from './normalize';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

/** The few fields the figures need. */
export interface ActivityRecord {
  kind: RecordKind;
  status?: string | null;
  open?: boolean;
  occurredAt: Date;
  acknowledgedAt?: Date | null;
  closedAt?: Date | null;
}

export interface RecordCounts {
  incidents: number | null;
  errors: number | null;
  deployments: number | null;
  activeDeployments: number | null;
  openPullRequests: number | null;
  closedPullRequests: number | null;
  activeTasks: number | null;
  openedTasks: number | null;
  closedTasks: number | null;
}

const within = (at: Date | null | undefined, { start, end }: ActivityWindow): boolean =>
  !!at && at.getTime() >= start.getTime() && at.getTime() <= end.getTime();

/** Whether the record was open at `at`. A record with no closing date that is not open closed at an unknown time. */
const openAt = (record: ActivityRecord, at: Date): boolean => {
  if (record.occurredAt.getTime() > at.getTime()) return false;
  return record.closedAt ? record.closedAt.getTime() > at.getTime() : record.open === true;
};

/** Counts for one window. `reported` holds the kinds the project has ever had a record of. */
export function countRecords(
  records: ActivityRecord[],
  reported: ReadonlySet<RecordKind>,
  window: ActivityWindow,
): RecordCounts {
  const tally = (kind: RecordKind, test: (record: ActivityRecord) => boolean): number | null =>
    reported.has(kind) ? records.filter((record) => record.kind === kind && test(record)).length : null;
  const started = (record: ActivityRecord) => within(record.occurredAt, window);
  const closed = (record: ActivityRecord) => within(record.closedAt, window);
  const openAtEnd = (record: ActivityRecord) => openAt(record, window.end);

  return {
    incidents: tally('INCIDENT', started),
    errors: tally('ERROR', started),
    deployments: tally('DEPLOYMENT', started),
    activeDeployments: tally('DEPLOYMENT', openAtEnd),
    openPullRequests: tally('PULL_REQUEST', openAtEnd),
    closedPullRequests: tally('PULL_REQUEST', closed),
    activeTasks: tally('TASK', openAtEnd),
    openedTasks: tally('TASK', started),
    closedTasks: tally('TASK', closed),
  };
}

/** Splits a window into UTC days. The first and last are cut to the window. */
export function dailyWindows(window: ActivityWindow): ActivityWindow[] {
  const days: ActivityWindow[] = [];
  let start = window.start.getTime();
  const end = window.end.getTime();
  while (start <= end) {
    const nextDay = (Math.floor(start / DAY_MS) + 1) * DAY_MS;
    days.push({ start: new Date(start), end: new Date(Math.min(nextDay - 1, end)) });
    start = nextDay;
  }
  return days;
}

/** The UTC midnight a day's row is labelled with, also when the window cuts the day. */
export const utcDay = (at: Date): Date => new Date(Math.floor(at.getTime() / DAY_MS) * DAY_MS);

export type IncidentTrend = 'DECREASING' | 'STABLE' | 'INCREASING' | 'UNKNOWN';

export interface IncidentStats {
  total: number;
  active: number;
  lastIncidentAt: Date | null;
  /** Incidents in the last 30 days against the 30 days before. */
  trend: IncidentTrend;
  /** Mean hours from start to resolution, over resolved incidents. */
  mttrHours: number | null;
  /** Mean hours from start to acknowledgement. */
  mttaHours: number | null;
}

const TREND_DAYS = 30;

const meanHours = (records: ActivityRecord[], field: 'closedAt' | 'acknowledgedAt'): number | null => {
  const spans = records
    .filter((record) => record[field] && record[field]!.getTime() >= record.occurredAt.getTime())
    .map((record) => record[field]!.getTime() - record.occurredAt.getTime());
  if (spans.length === 0) return null;
  return Math.round((spans.reduce((sum, span) => sum + span, 0) / spans.length / HOUR_MS) * 10) / 10;
};

/** Null when no incident has ever been reported for the project. */
export function incidentStats(incidents: ActivityRecord[], now: number = Date.now()): IncidentStats | null {
  if (incidents.length === 0) return null;
  const recentStart = now - TREND_DAYS * DAY_MS;
  const previousStart = now - 2 * TREND_DAYS * DAY_MS;
  let recent = 0;
  let previous = 0;
  let last = 0;
  for (const { occurredAt } of incidents) {
    const at = occurredAt.getTime();
    if (at > last) last = at;
    if (at > recentStart && at <= now) recent++;
    else if (at > previousStart && at <= recentStart) previous++;
  }
  return {
    total: incidents.length,
    active: incidents.filter((incident) => incident.open).length,
    lastIncidentAt: new Date(last),
    trend: recent > previous ? 'INCREASING' : recent < previous ? 'DECREASING' : 'STABLE',
    mttrHours: meanHours(incidents.filter((incident) => !incident.open), 'closedAt'),
    mttaHours: meanHours(incidents, 'acknowledgedAt'),
  };
}

export interface DeploymentRecord extends ActivityRecord {
  environment?: string | null;
  version?: string | null;
  data?: Record<string, any> | null;
}

const finishedSpan = (record: DeploymentRecord): number | null => {
  if (typeof record.data?.durationSeconds === 'number') return record.data.durationSeconds / 60;
  if (!record.closedAt) return null;
  const span = record.closedAt.getTime() - record.occurredAt.getTime();
  return span > 0 ? span / 60_000 : null;
};

const mean = (values: number[]): number | null =>
  values.length ? Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 10) / 10 : null;

/** Deployments a day, for the days of the window. Empty when none were ever reported. */
export function deploymentMetrics(deployments: DeploymentRecord[], window: ActivityWindow) {
  if (deployments.length === 0) return [];
  return dailyWindows(window).map((day) => {
    const today = deployments.filter((deployment) => within(deployment.occurredAt, day));
    return {
      date: utcDay(day.start),
      totalDeployments: today.length,
      successfulDeployments: today.filter(({ status }) => status === 'SUCCESS').length,
      failedDeployments: today.filter(({ status }) => status === 'FAILED' || status === 'ROLLBACK').length,
      averageDeploymentMinutes: mean(today.map(finishedSpan).filter((span): span is number => span !== null)),
    };
  });
}

const newestFirst = <T extends ActivityRecord>(records: T[]): T[] =>
  [...records].sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime());

/** One entry per CI pipeline that has deployed the project. */
export function deploymentPipelines(deployments: DeploymentRecord[]) {
  const groups = new Map<string, DeploymentRecord[]>();
  for (const deployment of newestFirst(deployments)) {
    const name = deployment.data?.ciPipeline;
    if (!name) continue;
    const id = `${deployment.data?.ciProvider ?? ''}:${name}`;
    groups.set(id, [...(groups.get(id) ?? []), deployment]);
  }
  return [...groups.entries()].map(([id, runs]) => {
    const finished = runs.filter((run) => !run.open);
    const succeeded = finished.filter((run) => run.status === 'SUCCESS');
    return {
      id,
      name: runs[0].data!.ciPipeline as string,
      provider: (runs[0].data!.ciProvider as string) ?? null,
      lastRun: runs[0].occurredAt,
      lastStatus: runs[0].status ?? null,
      runs: runs.length,
      successRate: finished.length ? Math.round((succeeded.length / finished.length) * 100) : null,
    };
  });
}

export interface StoredEnvironment {
  name: string;
  description?: string;
  status?: string;
  healthStatus?: string;
  url?: string;
  created?: Date;
  updated?: Date;
}

/**
 * The project's environments: the ones described on the project plus any a
 * deployment names. The running version is the newest successful deployment's.
 */
export function projectEnvironments(projectId: string, stored: StoredEnvironment[], deployments: DeploymentRecord[]) {
  const byName = new Map<string, any>();
  for (const environment of stored) {
    byName.set(environment.name.toLowerCase(), { ...environment, id: `${projectId}:${environment.name}` });
  }
  for (const deployment of newestFirst(deployments)) {
    const name = deployment.environment;
    if (!name) continue;
    const key = name.toLowerCase();
    const entry = byName.get(key) ?? { id: `${projectId}:${name}`, name };
    entry.lastDeployment = entry.lastDeployment ?? deployment.occurredAt;
    if (!entry.currentVersion && deployment.status === 'SUCCESS') entry.currentVersion = deployment.version ?? null;
    byName.set(key, entry);
  }
  return [...byName.values()];
}
