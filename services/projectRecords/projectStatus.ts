/**
 * The questions the project views ask, answered from the record store and the
 * project's checkout. GraphQL resolvers and the REST routes both use these, so
 * the two give the same answers.
 */
import type { IReactorProject } from '../../types/service.types';
import type ReactorProjectRecordService from '../ReactorProjectRecordService';
import { gitRepository } from '../projectMetrics/gitRepository';
import { metricsWindow } from '../projectMetrics/projectMetrics';
import { deploymentMetrics, deploymentPipelines, incidentStats, projectEnvironments, type IncidentStats } from './activity';
import type { RecordKind } from './normalize';
import * as present from './present';

type Project = Partial<IReactorProject>;
type Context = Reactory.Server.IReactoryContext;

export interface ListArgs {
  limit?: number | null;
  skip?: number | null;
  open?: boolean | null;
  environment?: string | null;
}

/** Pipelines and environments look this far back. */
const RECENT_DAYS = 90;
const MAX_LIST = 100;

export const recordService = (context: Context): ReactorProjectRecordService =>
  context.getService<ReactorProjectRecordService>('reactor.ReactorProjectRecordService@1.0.0');

const page = (args: ListArgs) => ({
  limit: Math.min(Math.max(args.limit ?? 25, 1), MAX_LIST),
  skip: Math.max(args.skip ?? 0, 0),
  open: args.open ?? undefined,
  environment: args.environment ?? undefined,
});

const PRESENT: Partial<Record<RecordKind, (row: any) => any>> = {
  DEPLOYMENT: present.deployment,
  INCIDENT: present.incident,
  ALERT: present.alert,
  ERROR: present.projectError,
  PULL_REQUEST: present.pullRequest,
  TASK: present.task,
  EVENT: present.historyItem,
};

export async function projectRecords(context: Context, project: Project, kind: RecordKind, args: ListArgs = {}): Promise<any[] | null> {
  if (kind === 'COMMIT') return projectCommits(context, project, args);
  const rows = await recordService(context).list([project._id], { kinds: [kind], ...page(args) });
  return rows.map(PRESENT[kind]!);
}

/** Reported commits, else the checkout's. Null when there is neither. */
export async function projectCommits(context: Context, project: Project, args: ListArgs = {}): Promise<any[] | null> {
  const { limit, skip } = page(args);
  const records = recordService(context);
  const repoUrl = project.repoUrl || (await gitRepository.info(project.repoPath))?.webUrl;
  if (await records.has(project._id, { kinds: ['COMMIT'] })) {
    const rows = await records.list([project._id], { kinds: ['COMMIT'], limit, skip });
    return rows.map((row) => present.commit(row, repoUrl));
  }
  const commits = await gitRepository.commits(project.repoPath, limit, skip);
  return commits?.map((commit) =>
    present.commit(
      { _id: commit.hash, externalId: commit.hash, title: commit.title, person: commit.author, occurredAt: commit.committedAt },
      repoUrl,
    ),
  ) ?? null;
}

export async function projectIncidentStats(context: Context, project: Project): Promise<IncidentStats | null> {
  return incidentStats(await recordService(context).incidents(project._id));
}

const recentDeployments = (context: Context, project: Project): Promise<any[]> =>
  recordService(context).deploymentsSince(project._id, new Date(Date.now() - RECENT_DAYS * 24 * 60 * 60 * 1000));

export async function environmentsOf(context: Context, project: Project) {
  return projectEnvironments(String(project._id), project.environments ?? [], await recentDeployments(context, project));
}

export async function pipelinesOf(context: Context, project: Project) {
  return deploymentPipelines(await recentDeployments(context, project));
}

export async function deploymentMetricsOf(context: Context, project: Project, startDate?: Date, endDate?: Date) {
  const window = metricsWindow(startDate, endDate);
  const records = recordService(context);
  const inWindow = await records.deploymentsSince(project._id, window.start);
  if (inWindow.length > 0) return deploymentMetrics(inWindow, window);
  // Nothing in the window: zeros when deployments are reported at all, no series when they are not.
  const [any] = await records.list([project._id], { kinds: ['DEPLOYMENT'], limit: 1 });
  return any ? deploymentMetrics([any], window) : [];
}
