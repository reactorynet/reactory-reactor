import Reactory from '@reactorynet/reactory-core';
import mongoose from 'mongoose';
import { ObjectId } from 'mongodb';
import { service } from '@reactory/server-core/application/decorators';
import { ReactorProjectModel } from '../models/ReactorProject';
import { ReactorProjectRecordModel } from '../models/ReactorProjectRecord';
import type { IReactorProject } from '../types/service.types';
import {
  insertDefaults,
  MAX_RECORDS,
  normalizeRecord,
  PAYLOAD_KEYS,
  RECORD_KINDS,
  RecordError,
  sourceName,
  type NormalizedRecord,
  type RecordKind,
} from './projectRecords/normalize';
import {
  normalizeDeploymentConfig,
  normalizeEnvironment,
  normalizeSecurity,
  normalizeTeam,
} from './projectRecords/snapshot';
import { countRecords, type ActivityRecord, type RecordCounts } from './projectRecords/activity';
import { historyQuery, type HistoryFilter } from './projectRecords/history';
import type { ActivityWindow } from './projectMetrics/gitActivity';

export interface ProjectDataError {
  /** The payload key the problem is under: `deployments`, `security`, ... */
  section: string;
  index: number | null;
  externalId: string | null;
  message: string;
}

export interface ProjectDataResult {
  projectId: string;
  source: string;
  created: number;
  updated: number;
  failed: number;
  errors: ProjectDataError[];
}

export interface RecordQuery {
  kinds?: RecordKind[];
  open?: boolean;
  status?: string;
  environment?: string;
  title?: string;
  limit?: number;
  skip?: number;
}

const recordKey = (kind: string, externalId: string): string => `${kind}\n${externalId}`;
const messageOf = (error: unknown): string => (error as Error)?.message ?? String(error);
const ACTIVITY_KINDS: RecordKind[] = ['INCIDENT', 'ERROR', 'DEPLOYMENT', 'PULL_REQUEST', 'TASK'];

@service({
  id: 'reactor.ReactorProjectRecordService@1.0.0',
  name: 'ReactorProjectRecordService',
  nameSpace: 'reactor',
  version: '1.0.0',
  description: 'Stores and reads the deployments, incidents, commits and other activity reported against a project',
  serviceType: 'data',
  dependencies: [],
})
class ReactorProjectRecordService implements Reactory.Service.IReactoryService {
  name = 'ReactorProjectRecordService';
  nameSpace = 'reactor';
  version = '1.0.0';
  context: Reactory.Server.IReactoryContext;
  props: Reactory.Service.IReactoryServiceProps;

  constructor(props: Reactory.Service.IReactoryServiceProps, context: Reactory.Server.IReactoryContext) {
    this.props = props;
    this.context = context;
  }

  description?: string;
  tags?: string[];
  toString(includeVersion?: boolean): string {
    return includeVersion ? `${this.nameSpace}.${this.name}@${this.version}` : this.name;
  }

  /**
   * Stores a report. Items are independent: a bad one is returned in `errors`
   * and the rest are stored. Sending the same item again updates it.
   *
   * The caller has checked that the user may report for this project.
   */
  async ingest(project: Partial<IReactorProject>, payload: any): Promise<ProjectDataResult> {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new RecordError('The report must be an object');
    const source = sourceName(payload.source);
    const projectId = new ObjectId(String(project._id));
    const result: ProjectDataResult = { projectId: String(projectId), source, created: 0, updated: 0, failed: 0, errors: [] };
    const reject = (section: string, index: number | null, externalId: string | null, error: unknown) => {
      // Only our own validation messages go back to the caller.
      if (!(error instanceof RecordError)) throw error;
      result.failed++;
      result.errors.push({ section, index, externalId, message: error.message });
    };

    const now = new Date();
    const records: Array<{ record: NormalizedRecord; index: number }> = [];
    let total = 0;
    for (const kind of RECORD_KINDS) {
      const section = PAYLOAD_KEYS[kind];
      const items = payload[section];
      if (items === undefined || items === null) continue;
      if (!Array.isArray(items)) throw new RecordError(`${section} must be a list`);
      total += items.length;
      if (total > MAX_RECORDS) throw new RecordError(`Send at most ${MAX_RECORDS} records at a time`);
      items.forEach((item, index) => {
        try {
          records.push({ record: normalizeRecord(kind, item, now), index });
        } catch (error) {
          reject(section, index, item?.externalId ?? item?.hash ?? null, error);
        }
      });
    }

    await this.storeRecords(projectId, source, records, now, result, reject);
    await this.storeSnapshot(project, projectId, payload, now, result, reject);
    return result;
  }

  private async storeRecords(
    projectId: ObjectId,
    source: string,
    records: Array<{ record: NormalizedRecord; index: number }>,
    now: Date,
    result: ProjectDataResult,
    reject: (section: string, index: number, externalId: string, error: unknown) => void,
  ): Promise<void> {
    if (records.length === 0) return;

    const known = new Map<string, { closedAt?: Date; acknowledgedAt?: Date }>();
    const existing = await ReactorProjectRecordModel.find(
      { project: projectId, source, externalId: { $in: records.map(({ record }) => record.externalId) } },
      { kind: 1, externalId: 1, closedAt: 1, acknowledgedAt: 1 },
    ).lean<any[]>();
    for (const row of existing) known.set(recordKey(row.kind, row.externalId), row);

    const operations: any[] = [];
    for (const { record, index } of records) {
      const key = recordKey(record.kind, record.externalId);
      const current: any = known.get(key);
      if (!current && record.missing.length > 0) {
        const error = new RecordError(`${record.missing.join(', ')} required for a record that does not exist yet`);
        reject(PAYLOAD_KEYS[record.kind], index, record.externalId, error);
        continue;
      }

      const set: Record<string, any> = { ...record.set, updated: now };
      for (const [field, value] of Object.entries(record.ifUnset)) if (!current?.[field]) set[field] = value;
      for (const [field, value] of Object.entries(record.data)) set[`data.${field}`] = value;
      const onInsert = { ...insertDefaults(record, now), created: now, ...(this.reporterId() ? { createdBy: this.reporterId() } : {}) };

      operations.push({
        updateOne: {
          filter: { project: projectId, kind: record.kind, source, externalId: record.externalId },
          update: {
            $set: set,
            $setOnInsert: onInsert,
            ...(record.unset.length ? { $unset: Object.fromEntries(record.unset.map((field) => [field, ''])) } : {}),
          },
          upsert: true,
        },
      });
      // A later item in the same report may update this one.
      const next: any = { ...current, ...set };
      record.unset.forEach((field) => delete next[field]);
      known.set(key, next);
    }
    // In order, so two items for one record land in the order they were sent.
    if (operations.length === 0) return;
    const written = await ReactorProjectRecordModel.bulkWrite(operations, { ordered: true });
    // Counted by the database: another report may have created a record meanwhile.
    result.created += written.upsertedCount;
    result.updated += written.matchedCount;
  }

  private async storeSnapshot(
    project: Partial<IReactorProject>,
    projectId: ObjectId,
    payload: any,
    now: Date,
    result: ProjectDataResult,
    reject: (section: string, index: number | null, externalId: string | null, error: unknown) => void,
  ): Promise<void> {
    if (payload.environments !== undefined && payload.environments !== null) {
      if (!Array.isArray(payload.environments) || payload.environments.length > 100) {
        throw new RecordError('environments must be a list of at most 100');
      }
      for (const [index, item] of payload.environments.entries()) {
        try {
          const environment = normalizeEnvironment(item);
          if (await this.storeEnvironment(projectId, environment, now)) result.created++;
          else result.updated++;
        } catch (error) {
          reject('environments', index, item?.name ?? null, error);
        }
      }
    }

    const set: Record<string, any> = {};
    const section = async (name: string, read: (value: any) => Promise<Record<string, any>>) => {
      if (payload[name] === undefined || payload[name] === null) return;
      try {
        Object.assign(set, await read(payload[name]));
        result.updated++;
      } catch (error) {
        reject(name, null, null, error);
      }
    };
    const prefixed = (prefix: string, values: Record<string, any>) =>
      Object.fromEntries(Object.entries(values).map(([field, value]) => [`${prefix}.${field}`, value]));

    await section('deploymentConfig', async (value) => prefixed('deploymentConfig', normalizeDeploymentConfig(value)));
    await section('security', async (value) => {
      const { set: fields, securityContactEmail } = normalizeSecurity(value);
      if (securityContactEmail) [fields.securityContact] = await this.userIds([securityContactEmail]);
      return prefixed('security', fields);
    });
    await section('team', async (value) => {
      const team = normalizeTeam(value);
      return {
        ...(team.ownerEmail ? { owner: (await this.userIds([team.ownerEmail]))[0] } : {}),
        ...(team.engineerEmails ? { engineers: await this.userIds(team.engineerEmails) } : {}),
        ...(team.ownerTeam ? { ownerTeam: (await this.teamIds(project, [team.ownerTeam]))[0] } : {}),
        ...(team.teams ? { teams: await this.teamIds(project, team.teams) } : {}),
      };
    });
    if (Object.keys(set).length > 0) {
      await ReactorProjectModel.updateOne({ _id: projectId }, { $set: { ...set, updated: now } });
    }
  }

  /** Adds or updates one environment in place, so reports for different ones do not overwrite each other. */
  async storeEnvironment(projectId: ObjectId, environment: Record<string, any> & { name: string }, now = new Date()): Promise<boolean> {
    const fields = Object.entries(environment).filter(([field]) => field !== 'name');
    const updated = await ReactorProjectModel.updateOne(
      { _id: projectId, 'environments.name': environment.name },
      { $set: { ...Object.fromEntries(fields.map(([field, value]) => [`environments.$.${field}`, value])), 'environments.$.updated': now } },
    );
    if (updated.matchedCount > 0) return false;
    await ReactorProjectModel.updateOne(
      { _id: projectId, 'environments.name': { $ne: environment.name } },
      { $push: { environments: { ...environment, created: now, updated: now } } },
    );
    return true;
  }

  private reporterId(): any {
    return (this.context.user as any)?._id ?? null;
  }

  /** The users with these emails, in order. A name nobody has is an error, not a new user. */
  private async userIds(emails: string[]): Promise<any[]> {
    const users = await mongoose.models.User.find({ email: { $in: emails } }, { email: 1 }).lean<any[]>();
    const byEmail = new Map(users.map((user) => [user.email, user._id]));
    const unknown = emails.filter((email) => !byEmail.has(email));
    if (unknown.length > 0) throw new RecordError(`No user with email ${unknown.join(', ')}`);
    return emails.map((email) => byEmail.get(email));
  }

  private async teamIds(project: Partial<IReactorProject>, names: string[]): Promise<any[]> {
    const organization: any = (project.organization as any)?._id ?? project.organization;
    const teams = await mongoose.models.Team.find(
      { name: { $in: names }, deleted: { $ne: true }, ...(organization ? { organization } : {}) },
      { name: 1 },
    ).lean<any[]>();
    const byName = new Map(teams.map((team) => [team.name, team._id]));
    const unknown = names.filter((name) => !byName.has(name));
    if (unknown.length > 0) throw new RecordError(`No team named ${unknown.join(', ')}`);
    // Without an organization to look in, a shared name could be anyone's team.
    const shared = names.filter((name) => teams.filter((team) => team.name === name).length > 1);
    if (shared.length > 0) throw new RecordError(`More than one team is named ${shared.join(', ')}`);
    return names.map((name) => byName.get(name));
  }

  private query(projectIds: any[], { kinds, open, status, environment, title }: RecordQuery): Record<string, any> {
    return {
      project: projectIds.length === 1 ? new ObjectId(String(projectIds[0])) : { $in: projectIds.map((id) => new ObjectId(String(id))) },
      ...(kinds?.length ? { kind: kinds.length === 1 ? kinds[0] : { $in: kinds } } : {}),
      ...(open === undefined || open === null ? {} : { open }),
      ...(status ? { status } : {}),
      ...(environment ? { environment } : {}),
      ...(title ? { title: { $regex: title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } } : {}),
    };
  }

  /** Records of the given projects, newest first. */
  async list(projectIds: any[], query: RecordQuery = {}): Promise<any[]> {
    if (projectIds.length === 0) return [];
    const limit = Math.min(Math.max(query.limit ?? 25, 1), 500);
    return ReactorProjectRecordModel.find(this.query(projectIds, query))
      .sort({ occurredAt: -1, _id: -1 })
      .skip(Math.max(query.skip ?? 0, 0))
      .limit(limit)
      .lean<any[]>();
  }

  async count(projectIds: any[], query: RecordQuery = {}): Promise<number> {
    return projectIds.length === 0 ? 0 : ReactorProjectRecordModel.countDocuments(this.query(projectIds, query));
  }

  async find(id: string): Promise<any | null> {
    return ObjectId.isValid(id) ? ReactorProjectRecordModel.findById(id).lean<any>() : null;
  }

  async findReported(projectId: any, kind: RecordKind, source: string, externalId: string): Promise<any | null> {
    return ReactorProjectRecordModel.findOne({ project: new ObjectId(String(projectId)), kind, source, externalId }).lean<any>();
  }

  async has(projectId: any, query: RecordQuery): Promise<boolean> {
    return (await ReactorProjectRecordModel.exists(this.query([projectId], query))) !== null;
  }

  /** Every incident of a project, with only what `incidentStats` reads. */
  async incidents(projectId: any): Promise<ActivityRecord[]> {
    return ReactorProjectRecordModel.find(this.query([projectId], { kinds: ['INCIDENT'] }), {
      kind: 1, status: 1, open: 1, occurredAt: 1, acknowledgedAt: 1, closedAt: 1,
    }).lean<any[]>();
  }

  /** A project's deployments since `since`, for metrics, pipelines and environments. */
  async deploymentsSince(projectId: any, since: Date): Promise<any[]> {
    return ReactorProjectRecordModel.find(
      { ...this.query([projectId], { kinds: ['DEPLOYMENT'] }), occurredAt: { $gte: since } },
    ).lean<any[]>();
  }

  async history(projectId: any, filter: HistoryFilter | null | undefined, page: number, pageSize: number) {
    const query = { project: new ObjectId(String(projectId)), ...historyQuery(filter) };
    const skip = (page - 1) * pageSize;
    const [total, records] = await Promise.all([
      ReactorProjectRecordModel.countDocuments(query),
      ReactorProjectRecordModel.find(query).sort({ occurredAt: -1, _id: -1 }).skip(skip).limit(pageSize).lean<any[]>(),
    ]);
    return { records, paging: { total, page, pageSize, hasNext: skip + records.length < total } };
  }

  /**
   * Counts for each project over each window. One read serves every project
   * and window, so a portfolio or a year of days costs no more queries than
   * one project and one month.
   */
  async counts(projectIds: string[], windows: ActivityWindow[]): Promise<Map<string, RecordCounts[]>> {
    const ids = projectIds.map((id) => new ObjectId(id));
    const results = new Map<string, RecordCounts[]>();
    if (ids.length === 0 || windows.length === 0) return results;
    const start = windows[0].start;
    const end = windows[windows.length - 1].end;

    const [kinds, rows] = await Promise.all([
      ReactorProjectRecordModel.aggregate([
        { $match: { project: { $in: ids }, kind: { $in: ACTIVITY_KINDS } } },
        { $group: { _id: { project: '$project', kind: '$kind' } } },
      ]),
      ReactorProjectRecordModel.find(
        {
          project: { $in: ids },
          kind: { $in: ACTIVITY_KINDS },
          occurredAt: { $lte: end },
          $or: [{ occurredAt: { $gte: start } }, { closedAt: { $gte: start } }, { open: true }],
        },
        { project: 1, kind: 1, open: 1, occurredAt: 1, closedAt: 1 },
      ).lean<any[]>(),
    ]);

    const reported = new Map<string, Set<RecordKind>>();
    for (const { _id } of kinds) {
      const id = String(_id.project);
      reported.set(id, (reported.get(id) ?? new Set()).add(_id.kind));
    }
    const byProject = new Map<string, ActivityRecord[]>();
    for (const row of rows) {
      const id = String(row.project);
      const list = byProject.get(id);
      if (list) list.push(row);
      else byProject.set(id, [row]);
    }
    for (const id of projectIds) {
      results.set(id, windows.map((window) => countRecords(byProject.get(id) ?? [], reported.get(id) ?? new Set(), window)));
    }
    return results;
  }

  /** Adds an entry to the project's own history, such as "status changed". Never fails the change it describes. */
  async recordEvent(project: Partial<IReactorProject>, event: { type: string; title: string; description?: string }): Promise<void> {
    try {
      const user: any = this.context.user;
      const name = [user?.firstName, user?.lastName].filter(Boolean).join(' ');
      await this.ingest(project, {
        source: 'reactory',
        events: [{ ...event, externalId: new ObjectId().toHexString(), reportedBy: name || undefined }],
      });
    } catch (error) {
      this.context.warn(`Could not add "${event.title}" to the history of ${project?.name}: ${messageOf(error)}`);
    }
  }

  async removeProject(projectId: any): Promise<void> {
    await ReactorProjectRecordModel.deleteMany({ project: new ObjectId(String(projectId)) });
  }
}

export default ReactorProjectRecordService;
