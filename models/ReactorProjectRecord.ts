/**
 * What happened to a project: deployments, incidents, alerts, errors, commits,
 * pull requests, tasks and free-form events, reported by whatever system knows
 * about them (CI, an incident tool, an issue tracker, a person).
 *
 * One collection holds every kind, so the project history is one sorted read
 * and every kind is ingested the same way. A record is identified by
 * (project, kind, source, externalId): reporting the same one again updates it,
 * so a source can resend freely. `services/projectRecords/normalize.ts` decides
 * what each kind accepts; nothing but `reactor.ReactorProjectRecordService@1.0.0`
 * should write here, so the model is not registered as a component.
 */
import mongoose, { Schema } from 'mongoose';
import { ObjectId } from 'mongodb';

const PersonSchema = new Schema({ name: String, email: String, avatar: String }, { _id: false });

const ReactorProjectRecordSchema: Schema = new Schema({
  project: { type: ObjectId, ref: 'ReactorProject', required: true },
  kind: { type: String, required: true },
  source: { type: String, required: true },
  externalId: { type: String, required: true },
  title: String,
  description: String,
  url: String,
  status: String,
  /** Still in progress: an unresolved incident, an open pull request, a running deployment. */
  open: { type: Boolean, default: false },
  severity: String,
  priority: String,
  environment: String,
  version: String,
  branch: String,
  /** When it happened or began. The history and every window use this. */
  occurredAt: { type: Date, required: true },
  acknowledgedAt: Date,
  /** When it ended: resolved, merged, closed, finished deploying. */
  closedAt: Date,
  person: PersonSchema,
  /** The fields only this kind has (CI build, stack trace, ...). */
  data: Schema.Types.Mixed,
  createdBy: { type: ObjectId, ref: 'User' },
  created: { type: Date, default: () => new Date() },
  updated: { type: Date, default: () => new Date() },
}, { minimize: true });

ReactorProjectRecordSchema.index({ project: 1, kind: 1, source: 1, externalId: 1 }, { unique: true });
ReactorProjectRecordSchema.index({ project: 1, occurredAt: -1, _id: -1 });
ReactorProjectRecordSchema.index({ project: 1, kind: 1, occurredAt: -1 });
ReactorProjectRecordSchema.index({ project: 1, kind: 1, open: 1 });

const ModelName = 'ReactorProjectRecord';
export const ReactorProjectRecordModel: mongoose.Model<any> =
  mongoose.models[ModelName] || mongoose.model<any>(ModelName, ReactorProjectRecordSchema, 'reactor_project_records');
