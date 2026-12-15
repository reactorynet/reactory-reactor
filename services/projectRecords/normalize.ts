/**
 * Turns what a source reports into what the record store holds.
 *
 * GraphQL checks the shape of its input, REST does not, and both end here, so
 * this file validates everything itself. It is pure: no database, no clock
 * other than the `now` it is given.
 *
 * A report may be partial. "Incident 42 is resolved" needs only the id and the
 * status when the incident is already known, so fields that are required to
 * create a record come back in `missing` and the service enforces them only for
 * records it has not seen.
 */

export const RECORD_KINDS = [
  'DEPLOYMENT',
  'INCIDENT',
  'ALERT',
  'ERROR',
  'COMMIT',
  'PULL_REQUEST',
  'TASK',
  'EVENT',
] as const;
export type RecordKind = (typeof RECORD_KINDS)[number];

/** The payload key each kind is reported under. Also the REST path segment. */
export const PAYLOAD_KEYS: Record<RecordKind, string> = {
  DEPLOYMENT: 'deployments',
  INCIDENT: 'incidents',
  ALERT: 'alerts',
  ERROR: 'errors',
  COMMIT: 'commits',
  PULL_REQUEST: 'pullRequests',
  TASK: 'tasks',
  EVENT: 'events',
};

/** The most records one request may carry. */
export const MAX_RECORDS = 1000;

const LIMITS = { id: 500, short: 500, long: 100_000 };

export interface NormalizedRecord {
  kind: RecordKind;
  externalId: string;
  /** Fields to write. Only what the report gave, so an update leaves the rest alone. */
  set: Record<string, any>;
  /** Dates the report implies but does not give. Used only where the record has none yet. */
  ifUnset: Record<string, Date>;
  /** Fields to clear, e.g. the closing date of a reopened incident. */
  unset: string[];
  /** Kind-specific fields, merged into `data`. */
  data: Record<string, any>;
  /** What a new record of this kind would still need. */
  missing: string[];
}

export class RecordError extends Error {}

const fail = (message: string): never => {
  throw new RecordError(message);
};

const isBlank = (value: unknown): boolean => value === undefined || value === null || value === '';

function text(value: unknown, field: string, limit: number): string | undefined {
  if (isBlank(value)) return undefined;
  if (typeof value !== 'string' && typeof value !== 'number') fail(`${field} must be text`);
  const result = String(value).trim();
  if (result.length > limit) fail(`${field} is longer than ${limit} characters`);
  return result || undefined;
}

export function date(value: unknown, field: string): Date | undefined {
  if (isBlank(value)) return undefined;
  const result = value instanceof Date ? value : new Date(value as string | number);
  if (Number.isNaN(result.getTime())) fail(`${field} is not a date`);
  return result;
}

/** Links are rendered as links, so only http(s) gets in. */
export function url(value: unknown, field: string): string | undefined {
  const raw = text(value, field, 2000);
  if (raw === undefined) return undefined;
  let protocol = '';
  try {
    protocol = new URL(raw).protocol;
  } catch {
    /* reported below */
  }
  if (protocol !== 'http:' && protocol !== 'https:') fail(`${field} must be an http or https address`);
  return raw;
}

function count(value: unknown, field: string): number | undefined {
  if (isBlank(value)) return undefined;
  const result = Number(value);
  if (!Number.isFinite(result) || result < 0) fail(`${field} must be a positive number`);
  return result;
}

const token = (value: string): string => value.trim().toUpperCase().replace(/[\s-]+/g, '_');

/** Reads an enum value, accepting the other names tools use for the same thing. */
export function oneOf(
  value: unknown,
  field: string,
  allowed: readonly string[],
  aliases: Record<string, string> = {},
): string | undefined {
  const raw = text(value, field, 100);
  if (raw === undefined) return undefined;
  const name = token(raw);
  const resolved = aliases[name] ?? name;
  if (!allowed.includes(resolved)) fail(`${field} must be one of ${allowed.join(', ')} (got ${raw})`);
  return resolved;
}

const SEVERITIES = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
const SEVERITY_ALIASES: Record<string, string> = {
  INFO: 'LOW', MINOR: 'LOW', WARNING: 'MEDIUM', MODERATE: 'MEDIUM', MAJOR: 'HIGH', ERROR: 'HIGH', FATAL: 'CRITICAL',
};

interface StatusRule {
  values: string[];
  aliases: Record<string, string>;
  open: string[];
  /** The status a new record has when the report gives none. */
  initial?: string;
  /** The status implied by a closing date alone. */
  closed?: string;
}

const STATUS: Partial<Record<RecordKind, StatusRule>> = {
  DEPLOYMENT: {
    values: ['PENDING', 'DEPLOYING', 'SUCCESS', 'FAILED', 'ROLLBACK'],
    aliases: {
      QUEUED: 'PENDING', IN_PROGRESS: 'DEPLOYING', RUNNING: 'DEPLOYING', SUCCEEDED: 'SUCCESS', COMPLETED: 'SUCCESS',
      FAILURE: 'FAILED', ERROR: 'FAILED', ROLLED_BACK: 'ROLLBACK',
    },
    open: ['PENDING', 'DEPLOYING'],
  },
  INCIDENT: {
    values: ['OPEN', 'ACKNOWLEDGED', 'RESOLVED'],
    aliases: {
      ACTIVE: 'OPEN', TRIGGERED: 'OPEN', NEW: 'OPEN', INVESTIGATING: 'ACKNOWLEDGED', IN_PROGRESS: 'ACKNOWLEDGED',
      CLOSED: 'RESOLVED', DONE: 'RESOLVED',
    },
    open: ['OPEN', 'ACKNOWLEDGED'],
    initial: 'OPEN',
    closed: 'RESOLVED',
  },
  ALERT: {
    values: ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'],
    aliases: { ACTIVE: 'OPEN', FIRING: 'OPEN', TRIGGERED: 'OPEN', ACKNOWLEDGED: 'IN_PROGRESS', OK: 'RESOLVED' },
    open: ['OPEN', 'IN_PROGRESS'],
    initial: 'OPEN',
    closed: 'RESOLVED',
  },
  ERROR: {
    values: ['OPEN', 'RESOLVED'],
    aliases: { ACTIVE: 'OPEN', UNRESOLVED: 'OPEN', CLOSED: 'RESOLVED', IGNORED: 'RESOLVED' },
    open: ['OPEN'],
    initial: 'OPEN',
    closed: 'RESOLVED',
  },
  PULL_REQUEST: {
    values: ['DRAFT', 'OPEN', 'MERGED', 'CLOSED'],
    aliases: { OPENED: 'OPEN', DECLINED: 'CLOSED' },
    open: ['DRAFT', 'OPEN'],
    initial: 'OPEN',
    closed: 'CLOSED',
  },
};

/**
 * Trackers name their own columns, so a task keeps its status as given and
 * these names are the ones that mean it is finished. A closing date does too.
 */
const TASK_CLOSED = ['DONE', 'CLOSED', 'RESOLVED', 'COMPLETED', 'COMPLETE', 'CANCELLED', 'CANCELED', 'WONT_DO', "WON'T_DO"];

export const EVENT_TYPES = [
  'NOTE', 'DOCUMENTATION', 'SECURITY', 'TEAM', 'METRICS', 'INFO', 'WARNING', 'ERROR', 'CRITICAL', 'SUCCESS',
];

function person(item: any, field: string): Record<string, string> | undefined {
  const value = item[field];
  if (isBlank(value)) return undefined;
  if (typeof value === 'string') {
    const raw = text(value, field, LIMITS.short)!;
    return raw.includes('@') && !raw.includes(' ') ? { name: raw, email: raw.toLowerCase() } : { name: raw };
  }
  if (typeof value !== 'object') fail(`${field} must be a name, an email or an object`);
  const email = text(value.email, `${field}.email`, LIMITS.short)?.toLowerCase();
  const name = text(value.name, `${field}.name`, LIMITS.short) ?? email;
  const avatar = url(value.avatar, `${field}.avatar`);
  if (!name) return undefined;
  return { name, ...(email ? { email } : {}), ...(avatar ? { avatar } : {}) };
}

const defined = (values: Record<string, any>): Record<string, any> =>
  Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));

/** Applies a status rule: the stored status, whether it is open, and when it closed. */
function applyStatus(
  kind: RecordKind,
  item: any,
  closedAt: Date | undefined,
  { set, unset, ifUnset, now }: { set: Record<string, any>; unset: string[]; ifUnset: Record<string, Date>; now: Date },
) {
  const rule = STATUS[kind];
  if (!rule) return;
  const status = oneOf(item.status, 'status', rule.values, rule.aliases) ?? (closedAt ? rule.closed : undefined);
  if (status === undefined) return;
  set.status = status;
  set.open = rule.open.includes(status);
  if (set.open) {
    if (closedAt) fail(`status ${status} and a closing date contradict each other`);
    unset.push('closedAt');
  } else if (closedAt) {
    set.closedAt = closedAt;
  } else {
    ifUnset.closedAt = now;
  }
}

/** Reads one reported item of `kind`. Throws a `RecordError` that says what is wrong with it. */
export function normalizeRecord(kind: RecordKind, item: any, now: Date = new Date()): NormalizedRecord {
  if (!item || typeof item !== 'object' || Array.isArray(item)) fail('must be an object');

  const hash = kind === 'COMMIT' ? text(item.hash, 'hash', 64) : undefined;
  if (hash && !/^[0-9a-f]{7,64}$/i.test(hash)) fail('hash is not a commit hash');
  const externalId = hash ?? text(item.externalId, 'externalId', LIMITS.id);
  if (!externalId) return fail(kind === 'COMMIT' ? 'hash is required' : 'externalId is required');

  const unset: string[] = [];
  const ifUnset: Record<string, Date> = {};
  const set: Record<string, any> = {
    title: text(item.title ?? item.name, 'title', LIMITS.short),
    description: text(item.description, 'description', LIMITS.long),
    url: url(item.url, 'url'),
  };
  const target = { set, unset, ifUnset, now };
  let data: Record<string, any> = {};
  let required: string[] = [];

  switch (kind) {
    case 'DEPLOYMENT': {
      const finished = date(item.deployedAt ?? item.finishedAt, 'deployedAt');
      set.version = text(item.version, 'version', LIMITS.short);
      set.environment = text(item.environment, 'environment', LIMITS.short);
      set.branch = text(item.branch, 'branch', LIMITS.short);
      set.person = person(item, 'deployedBy');
      applyStatus(kind, { status: item.status }, finished, target);
      set.occurredAt = date(item.startedAt, 'startedAt');
      data = {
        ciProvider: text(item.ciProvider, 'ciProvider', LIMITS.short),
        ciPipeline: text(item.ciPipeline, 'ciPipeline', LIMITS.short),
        ciBuildId: text(item.ciBuildId, 'ciBuildId', LIMITS.short),
        ciBuildUrl: url(item.ciBuildUrl, 'ciBuildUrl'),
        commitHash: text(item.commitHash, 'commitHash', 64),
        commitMessage: text(item.commitMessage, 'commitMessage', LIMITS.long),
        commitAuthor: text(item.commitAuthor, 'commitAuthor', LIMITS.short),
        durationSeconds: count(item.durationSeconds, 'durationSeconds'),
      };
      required = ['version', 'environment', 'status'];
      break;
    }
    case 'INCIDENT':
    case 'ALERT': {
      set.severity = oneOf(item.severity, 'severity', SEVERITIES, SEVERITY_ALIASES);
      set.priority = text(item.priority, 'priority', LIMITS.short);
      set.environment = text(item.environment, 'environment', LIMITS.short);
      set.occurredAt = date(item.startedAt, 'startedAt');
      set.acknowledgedAt = date(item.acknowledgedAt, 'acknowledgedAt');
      set.person = person(item, kind === 'INCIDENT' ? 'assignee' : 'reportedBy');
      applyStatus(kind, item, date(item.resolvedAt, 'resolvedAt'), target);
      if (kind === 'INCIDENT') {
        if (set.status === 'ACKNOWLEDGED' && !set.acknowledgedAt) ifUnset.acknowledgedAt = now;
      } else {
        set.title = set.title ?? text(item.message, 'message', LIMITS.short);
        data = { alertType: text(item.alertType, 'alertType', LIMITS.short) };
      }
      required = ['title'];
      break;
    }
    case 'ERROR': {
      set.title = set.title ?? text(item.message, 'message', LIMITS.short);
      set.severity = oneOf(item.severity, 'severity', SEVERITIES, SEVERITY_ALIASES);
      set.environment = text(item.environment, 'environment', LIMITS.short);
      set.version = text(item.version, 'version', LIMITS.short);
      set.occurredAt = date(item.occurredAt, 'occurredAt');
      applyStatus(kind, item, date(item.resolvedAt, 'resolvedAt'), target);
      data = {
        provider: text(item.provider, 'provider', LIMITS.short),
        stack: text(item.stack, 'stack', LIMITS.long),
        occurrences: count(item.occurrences, 'occurrences'),
      };
      required = ['title'];
      break;
    }
    case 'COMMIT': {
      const message = text(item.message, 'message', LIMITS.long);
      set.title = message?.split('\n')[0].slice(0, LIMITS.short);
      set.description = message?.includes('\n') ? message : undefined;
      set.branch = text(item.branch, 'branch', LIMITS.short);
      set.person = person(item, 'author');
      set.occurredAt = date(item.committedAt, 'committedAt');
      required = ['title', 'occurredAt'];
      break;
    }
    case 'PULL_REQUEST': {
      const merged = date(item.mergedAt, 'mergedAt');
      set.branch = text(item.branch, 'branch', LIMITS.short);
      set.person = person(item, 'author');
      set.occurredAt = date(item.openedAt, 'openedAt');
      applyStatus(
        kind,
        merged && isBlank(item.status) ? { status: 'MERGED' } : item,
        merged ?? date(item.closedAt, 'closedAt'),
        target,
      );
      data = {
        number: count(item.number, 'number'),
        targetBranch: text(item.targetBranch, 'targetBranch', LIMITS.short),
      };
      required = ['title'];
      break;
    }
    case 'TASK': {
      const closedAt = date(item.closedAt, 'closedAt');
      const status = text(item.status, 'status', 100);
      set.priority = text(item.priority, 'priority', LIMITS.short);
      set.person = person(item, 'assignee');
      set.occurredAt = date(item.openedAt, 'openedAt');
      if (status || closedAt) {
        const closed = Boolean(closedAt) || TASK_CLOSED.includes(token(status!));
        set.status = status ?? 'DONE';
        set.open = !closed;
        if (!closed) unset.push('closedAt');
        else if (closedAt) set.closedAt = closedAt;
        else ifUnset.closedAt = now;
      }
      data = {
        reference: text(item.reference, 'reference', LIMITS.short),
        dueDate: date(item.dueDate, 'dueDate'),
      };
      required = ['title'];
      break;
    }
    case 'EVENT': {
      set.severity = oneOf(item.severity, 'severity', SEVERITIES, SEVERITY_ALIASES);
      set.person = person(item, 'reportedBy');
      set.occurredAt = date(item.occurredAt, 'occurredAt');
      data = { type: oneOf(item.type, 'type', EVENT_TYPES) };
      required = ['title'];
      break;
    }
  }

  const cleanSet = defined(set);
  return {
    kind,
    externalId,
    set: cleanSet,
    ifUnset,
    unset,
    data: defined(data),
    missing: required.filter((field) => cleanSet[field] === undefined),
  };
}

/** What a new record gets for the fields its first report left out. */
export function insertDefaults(record: NormalizedRecord, now: Date = new Date()): Record<string, any> {
  const rule = STATUS[record.kind];
  // Only an end is known: that is also the best start there is.
  const defaults: Record<string, any> = { occurredAt: record.set.closedAt ?? now };
  if (rule?.initial) Object.assign(defaults, { status: rule.initial, open: rule.open.includes(rule.initial) });
  if (record.kind === 'TASK') Object.assign(defaults, { status: 'OPEN', open: true });
  if (record.kind === 'DEPLOYMENT' && !record.set.title) {
    defaults.title = `${record.set.version} to ${record.set.environment}`;
  }
  return Object.fromEntries(Object.entries(defaults).filter(([key]) => record.set[key] === undefined));
}

/** The source name a report is filed under. */
export function sourceName(value: unknown): string {
  const raw = text(value, 'source', 100);
  if (!raw) return fail('source is required: the system that reports this, such as github or pagerduty');
  return raw.toLowerCase();
}
