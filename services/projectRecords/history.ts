/**
 * The project history: every record as one timeline. A record's history type
 * and status are derived from its kind and state, and a filter on them is
 * turned back into a store query here so the two cannot drift apart.
 */
import type { RecordKind } from './normalize';

export const HISTORY_STATUSES = ['ERROR', 'WARNING', 'INFO', 'SUCCESS', 'NORMAL'] as const;
export type HistoryStatus = (typeof HISTORY_STATUSES)[number];

/** Record kinds that are a history type under their own name. */
const KIND_TYPES: RecordKind[] = ['DEPLOYMENT', 'INCIDENT', 'ALERT', 'ERROR', 'COMMIT', 'PULL_REQUEST', 'TASK'];

const EVENT_STATUS: Record<string, HistoryStatus> = {
  INFO: 'INFO', WARNING: 'WARNING', SECURITY: 'WARNING', ERROR: 'ERROR', CRITICAL: 'ERROR', SUCCESS: 'SUCCESS',
};

/** The status of each record state. The first rule that fits wins; what fits none is NORMAL. */
const STATUS_RULES: Array<{ kind: RecordKind; status?: string[]; is: HistoryStatus }> = [
  { kind: 'DEPLOYMENT', status: ['SUCCESS'], is: 'SUCCESS' },
  { kind: 'DEPLOYMENT', status: ['FAILED'], is: 'ERROR' },
  { kind: 'DEPLOYMENT', status: ['ROLLBACK'], is: 'WARNING' },
  { kind: 'DEPLOYMENT', status: ['PENDING', 'DEPLOYING'], is: 'INFO' },
  { kind: 'INCIDENT', status: ['OPEN', 'ACKNOWLEDGED'], is: 'ERROR' },
  { kind: 'INCIDENT', status: ['RESOLVED'], is: 'SUCCESS' },
  { kind: 'ALERT', status: ['OPEN', 'IN_PROGRESS'], is: 'WARNING' },
  { kind: 'ALERT', status: ['RESOLVED', 'CLOSED'], is: 'SUCCESS' },
  { kind: 'ERROR', status: ['OPEN'], is: 'ERROR' },
  { kind: 'ERROR', status: ['RESOLVED'], is: 'SUCCESS' },
];

export function historyType(record: { kind: RecordKind; data?: any }): string {
  return record.kind === 'EVENT' ? record.data?.type ?? 'INFO' : record.kind;
}

export function historyStatus(record: { kind: RecordKind; status?: string; data?: any }): HistoryStatus {
  if (record.kind === 'EVENT') return EVENT_STATUS[historyType(record)] ?? 'NORMAL';
  return STATUS_RULES.find((rule) => rule.kind === record.kind && rule.status!.includes(record.status ?? ''))?.is ?? 'NORMAL';
}

const typeClause = (type: string): Record<string, any> => {
  // An event without a type reads as INFO.
  const event = { kind: 'EVENT', 'data.type': type === 'INFO' ? { $in: ['INFO', null] } : type };
  return KIND_TYPES.includes(type as RecordKind) ? { $or: [{ kind: type }, event] } : event;
};

const statusClause = (status: HistoryStatus): Record<string, any> => {
  const states = (is: HistoryStatus) =>
    STATUS_RULES.filter((rule) => rule.is === is).map(({ kind, status: names }) => ({ kind, status: { $in: names } }));
  const eventTypes = (is: HistoryStatus) =>
    Object.entries(EVENT_STATUS).filter(([, value]) => value === is).map(([type]) => type as string | null);
  const clause = (is: HistoryStatus) => [
    ...states(is),
    { kind: 'EVENT', 'data.type': { $in: is === 'INFO' ? [...eventTypes(is), null] : eventTypes(is) } },
  ];
  if (status !== 'NORMAL') return { $or: clause(status) };
  return { $nor: HISTORY_STATUSES.filter((is) => is !== 'NORMAL').flatMap(clause) };
};

export interface HistoryFilter {
  type?: string | null;
  status?: string | null;
  search?: string | null;
  createdBy?: any;
  startDate?: Date | null;
  endDate?: Date | null;
}

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The store query for a history filter, without the project. */
export function historyQuery(filter: HistoryFilter | null | undefined): Record<string, any> {
  const clauses: Record<string, any>[] = [];
  if (filter?.type) clauses.push(typeClause(filter.type));
  if (filter?.status) clauses.push(statusClause(filter.status as HistoryStatus));
  if (filter?.search?.trim()) {
    const match = { $regex: escapeRegex(filter.search.trim().slice(0, 200)), $options: 'i' };
    clauses.push({ $or: [{ title: match }, { description: match }, { externalId: match }] });
  }
  if (filter?.createdBy) clauses.push({ createdBy: filter.createdBy });
  if (filter?.startDate || filter?.endDate) {
    clauses.push({
      occurredAt: {
        ...(filter.startDate ? { $gte: filter.startDate } : {}),
        ...(filter.endDate ? { $lte: filter.endDate } : {}),
      },
    });
  }
  if (clauses.length === 0) return {};
  return clauses.length === 1 ? clauses[0] : { $and: clauses };
}
