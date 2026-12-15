/** Shapes a stored record as the GraphQL type of its kind. REST returns the same shapes. */
import { commitUrl } from '../projectMetrics/gitRepository';
import { historyStatus, historyType } from './history';

type Row = any;

const base = (row: Row) => ({
  id: String(row._id ?? row.id),
  source: row.source ?? null,
  externalId: row.externalId ?? null,
  title: row.title ?? row.externalId,
  description: row.description ?? null,
  url: row.url ?? null,
  status: row.status ?? null,
  created: row.created ?? null,
  updated: row.updated ?? null,
});

const minutes = (row: Row): number | null => {
  if (typeof row.data?.durationSeconds === 'number') return Math.round((row.data.durationSeconds / 60) * 10) / 10;
  if (!row.closedAt) return null;
  const span = new Date(row.closedAt).getTime() - new Date(row.occurredAt).getTime();
  return span > 0 ? Math.round((span / 60_000) * 10) / 10 : null;
};

export const deployment = (row: Row) => ({
  ...base(row),
  name: row.title ?? null,
  version: row.version,
  environment: row.environment ? { id: `${row.project}:${row.environment}`, name: row.environment } : null,
  deployedBy: row.person ?? null,
  startedAt: row.occurredAt,
  deployedAt: row.closedAt ?? null,
  durationMinutes: minutes(row),
  ciProvider: row.data?.ciProvider ?? null,
  ciPipeline: row.data?.ciPipeline ?? null,
  ciBranch: row.branch ?? null,
  ciBuildId: row.data?.ciBuildId ?? null,
  ciBuildUrl: row.data?.ciBuildUrl ?? null,
  commitHash: row.data?.commitHash ?? null,
  commitMessage: row.data?.commitMessage ?? null,
  commitAuthor: row.data?.commitAuthor ?? null,
});

export const incident = (row: Row) => ({
  ...base(row),
  severity: row.severity ?? null,
  priority: row.priority ?? null,
  environment: row.environment ?? null,
  assignee: row.person ?? null,
  startedAt: row.occurredAt,
  acknowledgedAt: row.acknowledgedAt ?? null,
  resolvedAt: row.closedAt ?? null,
});

export const alert = (row: Row) => ({
  ...base(row),
  alertType: row.data?.alertType ?? null,
  message: row.title ?? row.externalId,
  severity: row.severity ?? null,
  priority: row.priority ?? null,
  environment: row.environment ?? null,
  resolvedAt: row.closedAt ?? null,
  created: row.occurredAt,
});

export const projectError = (row: Row) => ({
  ...base(row),
  message: row.title ?? row.externalId,
  stack: row.data?.stack ?? null,
  provider: row.data?.provider ?? row.source ?? null,
  link: row.url ?? null,
  severity: row.severity ?? null,
  environment: row.environment ?? null,
  occurrences: row.data?.occurrences ?? null,
  created: row.occurredAt,
});

export const commit = (row: Row, repoUrl?: string | null) => ({
  id: String(row._id),
  hash: row.externalId,
  shortHash: row.externalId.slice(0, 8),
  message: row.title ?? null,
  branch: row.branch ?? null,
  url: row.url ?? commitUrl(repoUrl, row.externalId),
  author: row.person ?? null,
  committedAt: row.occurredAt,
});

export const pullRequest = (row: Row) => ({
  ...base(row),
  number: row.data?.number ?? null,
  branch: row.branch ?? null,
  targetBranch: row.data?.targetBranch ?? null,
  author: row.person ?? null,
  openedAt: row.occurredAt,
  closedAt: row.closedAt ?? null,
});

export const task = (row: Row) => ({
  ...base(row),
  reference: row.data?.reference ?? row.externalId,
  status: row.status ?? 'OPEN',
  priority: row.priority ?? null,
  assignee: row.person ?? null,
  dueDate: row.data?.dueDate ?? null,
  openedAt: row.occurredAt,
  closedAt: row.closedAt ?? null,
});

export const historyItem = (row: Row) => ({
  ...base(row),
  type: historyType(row),
  status: historyStatus(row),
  // The reporter is loaded only when asked for (see the resolver).
  createdBy: row.createdBy ?? null,
  person: row.person ?? null,
  data: {
    ...(row.status ? { status: row.status } : {}),
    ...(row.severity ? { severity: row.severity } : {}),
    ...(row.environment ? { environment: row.environment } : {}),
    ...(row.version ? { version: row.version } : {}),
    ...(row.person?.name ? { person: row.person.name } : {}),
  },
  created: row.occurredAt,
});
