import mongoose from "mongoose";
import { ObjectId } from "mongodb";
import { mutation, property, query, resolver } from "@reactory/server-core/models/graphql/decorators/resolver";
import type { IReactorProject, ReactorProjectService } from "../../types/service.types";
import {
  projectScopeFilter,
  requireMember,
  requireProjectReporter,
} from "../../services/reactor/access";
import { gitRepository } from "../../services/projectMetrics/gitRepository";
import { historyItem } from "../../services/projectRecords/present";
import {
  deploymentMetricsOf,
  environmentsOf,
  pipelinesOf,
  projectIncidentStats,
  projectRecords,
  recordService,
  type ListArgs,
} from "../../services/projectRecords/projectStatus";

type Project = Partial<IReactorProject>;
type Context = Reactory.Server.IReactoryContext;

const projectService = (context: Context): ReactorProjectService =>
  context.getService<ReactorProjectService>("reactor.ReactorProjectService@1.0.0");

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * What is reported about a project: the fields the project views read and the
 * mutation that fills them.
 *
 * Property resolvers run on a project its parent query has already limited to
 * the caller's tenant, so they are not gated again. As in ReactorSystemGraph,
 * the decorators copy unbound functions: no `this` in here.
 */
//@ts-ignore
@resolver
class ReactorProjectData {
  resolver: any;

  @query("ReactorProjectsSummary")
  async ReactorProjectsSummary(_: any, _args: any, context: Context) {
    requireMember(context, "ReactorProjectsSummary");
    return projectService(context).getProjectsSummary(projectScopeFilter(context));
  }

  @mutation("ReactorReportProjectData")
  async ReactorReportProjectData(_: any, args: { project: string; report: any }, context: Context) {
    requireProjectReporter(context, "ReactorReportProjectData");
    const project = await projectService(context).getProject(args.project, projectScopeFilter(context));
    if (!project) throw new Error("Project not found");
    return recordService(context).ingest(project, args.report);
  }

  @property("ReactorProject", "deployments")
  deployments(project: Project, args: ListArgs, context: Context) {
    return projectRecords(context, project, "DEPLOYMENT", args);
  }

  @property("ReactorProject", "activeDeployment")
  async activeDeployment(project: Project, _: any, context: Context) {
    const [newest] = (await projectRecords(context, project, "DEPLOYMENT", { limit: 1, open: true })) ?? [];
    return newest ?? null;
  }

  @property("ReactorProject", "deploymentMetrics")
  deploymentMetrics(project: Project, args: { startDate?: Date; endDate?: Date }, context: Context) {
    return deploymentMetricsOf(context, project, args.startDate, args.endDate);
  }

  @property("ReactorProject", "deploymentPipelines")
  deploymentPipelines(project: Project, _: any, context: Context) {
    return pipelinesOf(context, project);
  }

  @property("ReactorProject", "environments")
  environments(project: Project, _: any, context: Context) {
    return environmentsOf(context, project);
  }

  @property("ReactorProject", "incidents")
  incidents(project: Project, args: ListArgs, context: Context) {
    return projectRecords(context, project, "INCIDENT", args);
  }

  @property("ReactorProject", "incidentActive")
  incidentActive(project: Project, _: any, context: Context) {
    return recordService(context).has(project._id, { kinds: ["INCIDENT"], open: true });
  }

  @property("ReactorProject", "incidentCount")
  incidentCount(project: Project, _: any, context: Context) {
    return recordService(context).count([project._id], { kinds: ["INCIDENT"] });
  }

  @property("ReactorProject", "incidentStats")
  incidentStats(project: Project, _: any, context: Context) {
    return projectIncidentStats(context, project);
  }

  @property("ReactorProject", "alerts")
  alerts(project: Project, args: ListArgs, context: Context) {
    return projectRecords(context, project, "ALERT", args);
  }

  @property("ReactorProject", "errors")
  errors(project: Project, args: ListArgs, context: Context) {
    return projectRecords(context, project, "ERROR", args);
  }

  @property("ReactorProject", "tasks")
  tasks(project: Project, args: ListArgs, context: Context) {
    return projectRecords(context, project, "TASK", args);
  }

  @property("ReactorProject", "pullRequests")
  pullRequests(project: Project, args: ListArgs, context: Context) {
    return projectRecords(context, project, "PULL_REQUEST", args);
  }

  @property("ReactorProject", "commits")
  commits(project: Project, args: ListArgs, context: Context) {
    return projectRecords(context, project, "COMMIT", args);
  }

  @property("ReactorProject", "history")
  async history(project: Project, args: { paging?: any; filter?: any }, context: Context) {
    const page = Math.max(args.paging?.page || 1, 1);
    const pageSize = Math.min(Math.max(args.paging?.pageSize || 25, 1), 100);
    const { createdBy, ...filter } = args.filter ?? {};
    // A day picked in a form arrives as its midnight and means the whole day.
    const end: Date | undefined = filter.endDate ? new Date(filter.endDate) : undefined;
    if (end && end.getTime() % DAY_MS === 0) filter.endDate = new Date(end.getTime() + DAY_MS - 1);
    const { records, paging } = await recordService(context).history(
      project._id,
      { ...filter, ...(ObjectId.isValid(createdBy) ? { createdBy: new ObjectId(createdBy) } : {}) },
      page,
      pageSize,
    );
    return { history: records.map(historyItem), paging };
  }

  @property("ReactorProjectHistoryItem", "createdBy")
  async historyItemCreatedBy(item: { createdBy?: any }) {
    if (!item.createdBy) return null;
    return mongoose.models.User.findById(item.createdBy, "firstName lastName email avatar").lean();
  }

  @property("ReactorProjectNote", "id")
  noteId(note: { id?: any }) {
    return note.id ? String(note.id) : null;
  }

  @property("ReactorProject", "activeBranch")
  async activeBranch(project: Project) {
    return project.activeBranch || ((await gitRepository.info(project.repoPath))?.activeBranch ?? null);
  }

  @property("ReactorProject", "mainBranch")
  async mainBranch(project: Project) {
    return project.mainBranch || ((await gitRepository.info(project.repoPath))?.mainBranch ?? null);
  }
}

export default ReactorProjectData;
