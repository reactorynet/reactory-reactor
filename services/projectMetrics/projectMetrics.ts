/**
 * Project metrics from the data Reactor actually has.
 *
 * - Branches, commits, contributors and the last commit come from the
 *   project's git checkout (`gitActivity.ts`).
 * - Teams and engineers come from the project's own `ownerTeam`, `teams`,
 *   `owner` and `engineers`, and the members of those teams.
 * - Incidents, errors, deployments, pull requests and tasks come from what is
 *   reported against the project (`services/projectRecords`). A kind nobody has
 *   ever reported for a project is null ("not measured") rather than a zero
 *   that reads as "none".
 */
import { ObjectId } from 'mongodb';
import type {
  IReactorProject,
  IReactorProjectMetrics,
  ReactorProjectMetricsQuery,
} from '../../types/service.types';
import type { RecordCounts } from '../projectRecords/activity';
import type { ActivityWindow, GitActivity } from './gitActivity';

export const DEFAULT_WINDOW_DAYS = 30;
export const MAX_WINDOW_DAYS = 366;
const DAY_MS = 24 * 60 * 60 * 1000;

const toDate = (value: unknown): Date | null => {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(value as string | number);
  return Number.isNaN(date.getTime()) ? null : date;
};

/**
 * The window to measure: `endDate` (default now) back to `startDate` (default
 * 30 days earlier). Dates given the wrong way round are swapped, and a window
 * longer than a year is shortened from the start.
 */
export function metricsWindow(startDate?: unknown, endDate?: unknown, now: number = Date.now()): ActivityWindow {
  let end = toDate(endDate) ?? new Date(now);
  let start = toDate(startDate) ?? new Date(end.getTime() - DEFAULT_WINDOW_DAYS * DAY_MS);
  if (start > end) [start, end] = [end, start];
  if (end.getTime() - start.getTime() > MAX_WINDOW_DAYS * DAY_MS) {
    start = new Date(end.getTime() - MAX_WINDOW_DAYS * DAY_MS);
  }
  return { start, end };
}

/** The id of an ObjectId, an id string, or a populated document. */
export function idOf(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value || null;
  if (typeof value === 'object') {
    const doc = value as { _id?: unknown; id?: unknown; toHexString?: () => string };
    if (typeof doc.toHexString === 'function') return doc.toHexString();
    if (doc._id !== undefined && doc._id !== value) return idOf(doc._id);
    if (typeof doc.id === 'string') return doc.id;
  }
  return null;
}

export interface TeamRecord {
  _id: unknown;
  members?: unknown[];
}

type ProjectPeople = Pick<Partial<IReactorProject>, 'ownerTeam' | 'teams' | 'owner' | 'engineers'>;

const projectTeams = (project: ProjectPeople): unknown[] => [
  ...(project.ownerTeam ? [project.ownerTeam] : []),
  ...(Array.isArray(project.teams) ? project.teams : []),
];

/** Distinct team ids across the owner team and the other teams. */
export function teamIds(project: ProjectPeople): string[] {
  return [...new Set(projectTeams(project).map(idOf).filter((id): id is string => !!id))];
}

/**
 * Distinct people on the project: its owner, its engineers, and the members
 * of its teams. Teams that arrive as ids are looked up with `loadTeams`.
 */
export async function countEngineers(
  project: ProjectPeople,
  loadTeams: (ids: string[]) => Promise<TeamRecord[]>,
): Promise<number> {
  const people = new Set<string>();
  const add = (value: unknown) => {
    const id = idOf(value);
    if (id) people.add(id);
  };

  add(project.owner);
  (Array.isArray(project.engineers) ? project.engineers : []).forEach(add);

  const unloaded: string[] = [];
  for (const team of projectTeams(project)) {
    const members = (team as TeamRecord | null)?.members;
    if (Array.isArray(members)) members.forEach(add);
    else {
      const id = idOf(team);
      if (id) unloaded.push(id);
    }
  }
  if (unloaded.length > 0) {
    for (const team of await loadTeams([...new Set(unloaded)])) (team.members ?? []).forEach(add);
  }
  return people.size;
}

/** The reported measurements of a project nothing reports to. */
const NOT_MEASURED: RecordCounts = {
  incidents: null,
  errors: null,
  deployments: null,
  activeDeployments: null,
  openPullRequests: null,
  closedPullRequests: null,
  activeTasks: null,
  openedTasks: null,
  closedTasks: null,
};

/** One metrics row for a project and window. */
export function projectMetricsRow(
  project: Pick<Partial<IReactorProject>, 'id'> & { _id?: unknown },
  window: ActivityWindow,
  git: GitActivity | null,
  people: { totalTeams: number | null; totalEngineers: number | null },
  reported: RecordCounts = NOT_MEASURED,
): IReactorProjectMetrics {
  return {
    projectId: idOf(project.id) ?? idOf(project._id),
    date: window.end,
    startDate: window.start,
    ...reported,
    totalBranches: git?.totalBranches ?? null,
    activeBranches: git?.activeBranches ?? null,
    commits: git?.commits ?? null,
    contributors: git?.contributors ?? null,
    lastCommitAt: git?.lastCommitAt ?? null,
    repository: git?.repository ?? null,
    totalTeams: people.totalTeams,
    totalEngineers: people.totalEngineers,
  };
}

/** The most projects one metrics request may name. */
export const MAX_METRICS_PROJECTS = 500;

const objectIds = (values?: string[] | null): ObjectId[] =>
  [...new Set((values ?? []).filter((id) => typeof id === 'string' && ObjectId.isValid(id)))].map(
    (id) => new ObjectId(id),
  );

/**
 * The project filter for a metrics request: projects named by id, owned or
 * worked on by one of the teams, or in one of the business units. Null when
 * the request names nothing. Throws when it names too many projects.
 */
export function metricsProjectFilter(query: ReactorProjectMetricsQuery | null | undefined): Record<string, any> | null {
  const projectIds = objectIds(query?.projectIds);
  const teams = objectIds(query?.teamIds);
  const businessUnits = objectIds(query?.businessUnitIds);
  if (projectIds.length > MAX_METRICS_PROJECTS) {
    throw new Error(`Ask for at most ${MAX_METRICS_PROJECTS} projects at a time`);
  }

  const any: Record<string, any>[] = [];
  if (projectIds.length) any.push({ _id: { $in: projectIds } });
  if (teams.length) any.push({ ownerTeam: { $in: teams } }, { teams: { $in: teams } });
  if (businessUnits.length) any.push({ businessUnit: { $in: businessUnits } });
  if (any.length === 0) return null;
  return any.length === 1 ? any[0] : { $or: any };
}
