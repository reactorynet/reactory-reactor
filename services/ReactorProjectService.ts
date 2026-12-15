import Reactory from "@reactorynet/reactory-core";
import fs from "fs";
import path from "path";
import { ObjectId } from "mongodb";
import { randomUUID } from "crypto";
import {
  ReactorProjectService,
  IReactorProject,
  PageReactorProjectResult,
  ReactorNodeAttributes,
  KnownReactorProjectTypes,
  IProjectProcessor,
  IProjectProcessorConfig,
  ReactorProjectDocumentation,
  PagedFilter,
  IReactorProjectMetrics,
  ReactorProjectMetricsQuery,
} from "../types/service.types";
import mongoose from "mongoose";
import { gitActivity, type ActivityWindow } from "./projectMetrics/gitActivity";
import { gitRepository } from "./projectMetrics/gitRepository";
import { repositoryDocuments } from "./projectMetrics/repositoryDocuments";
import { dailyWindows, utcDay, type RecordCounts } from "./projectRecords/activity";
import type ReactorProjectRecordService from "./ReactorProjectRecordService";
import {
  countEngineers,
  idOf,
  MAX_METRICS_PROJECTS,
  metricsProjectFilter,
  metricsWindow,
  projectMetricsRow,
  teamIds,
  type TeamRecord,
} from "./projectMetrics/projectMetrics";
import { ReactorCatalogJobStatus } from "../types/model.types";
import {
  PagingRequest,
  PagingResult,
} from "@reactory/server-core/database/types";
import { ReactorProjectModel } from "../models/ReactorProject";
import { ReactorGraphPerspectiveModel } from "../models/ReactorGraphPerspective";
import { service } from "@reactory/server-core/application/decorators";
import {
  JavaProjectProcessor,
  TSqlProjectProcessor,
  CSharpProjectProcessor,
  NodeJSProjectProcessor,
  ReactNativeProjectProcessor,
  PythonProjectProcessor,
  BackStageProjectProcessor,
  MarkdownProjectProcessor,
  FileProjectProcessor,
} from "./SystemGraphProjectProviders";
import JiraGraphProvider from "./ReactorGraphProviders/Jira/JiraGraphProvider";
import DatabaseGraphProvider from "./ReactorGraphProviders/Database/DatabaseGraphProvider";
import { nodeId, projectLogicalKey } from "./graph/GraphIdentity";
import { runProcessorsForProject } from "./graph/runProcessorsForProject";
import logger from "@reactory/server-core/logging";
import { CronExpressionParser } from "cron-parser";
import { ReactorNodeModel } from "../models/ReactorGraphNode";
import { ReactorNodeLinkModel } from "../models/ReactorNodeLink";

/**
 * Whether a project is named by its id. `ObjectId.isValid` also accepts any
 * twelve characters, which a project's name can be.
 */
const isObjectId = (value: unknown): boolean => /^[0-9a-f]{24}$/i.test(String(value));

/** What a person needs to be shown as. Never the whole user document. */
const PERSON_FIELDS = "firstName lastName email avatar";

/** References returned as documents rather than ids. */
const PROJECT_REFERENCES = [
  { path: "businessUnit" },
  { path: "organization" },
  { path: "ownerTeam" },
  { path: "teams" },
  { path: "owner", select: PERSON_FIELDS },
  { path: "engineers", select: PERSON_FIELDS },
  { path: "security.securityContact", select: PERSON_FIELDS },
  { path: "notes.createdBy", select: PERSON_FIELDS },
  { path: "primaryDocumentation.createdBy", select: PERSON_FIELDS },
  { path: "secondaryDocumentation.createdBy", select: PERSON_FIELDS },
];

/** Set by people and by reports (ReactorProjectRecordService), not by cataloging. */
const FIELDS_OWNED_ELSEWHERE = [
  "projectStatus",
  "owner",
  "engineers",
  "teams",
  "notes",
  "security",
  "environments",
  "deploymentConfig",
  "secondaryDocumentation",
];

@service({
  id: "reactor.ReactorProjectService@1.0.0",
  name: "ReactorProjectService",
  nameSpace: "reactor",
  version: "1.0.0",
  description: "Service for CRUD operations on Reactor Projects",
  serviceType: "data",
  dependencies: [
    { id: "core.ReactoryWorkflowService@1.0.0", alias: "workflowService" },
  ],
})
class ReactorProjectServiceImpl implements ReactorProjectService {
  context: Reactory.Server.IReactoryContext;
  props: Reactory.Service.IReactoryServiceProps;
  nameSpace = "reactor";
  name = "ReactorProjectService";
  version = "1.0.0";

  private processors: Record<string, IProjectProcessor> = {};
  private workflowService: Reactory.Service.IReactoryWorkflowService;
  constructor(
    props: Reactory.Service.IReactoryServiceProps,
    context: Reactory.Server.IReactoryContext
  ) {
    this.props = props;
    this.context = context;
    // configure processors
    this.processors["java"] = new JavaProjectProcessor(props, context);
    this.processors["tsql"] = new TSqlProjectProcessor(props, context);
    this.processors["csharp"] = new CSharpProjectProcessor(props, context);
    this.processors["nodejs"] = new NodeJSProjectProcessor(props, context);
    this.processors["reactnative"] = new ReactNativeProjectProcessor(
      props,
      context
    );
    this.processors["python"] = new PythonProjectProcessor(props, context);
    this.processors["backstage"] = new BackStageProjectProcessor(
      props,
      context
    );
    this.processors["markdown"] = new MarkdownProjectProcessor(props, context);
    // External source providers (registered, never fs-detected — invariant P3)
    this.processors["jira"] = new JiraGraphProvider(props, context);
    this.processors["db"] = new DatabaseGraphProvider(props, context);
    this.processors["file"] = new FileProjectProcessor(props, context);
  }

  setWorkflowService(
    workflowService: Reactory.Service.IReactoryWorkflowService
  ) {
    this.workflowService = workflowService;
  }

  getRepoUrl(project: Partial<IReactorProject>): string {
    if (project.repoUrl) {
      return project.repoUrl;
    }
    // Default to a GitHub URL based on nameSpace and name
    return `https://github.com/${project.nameSpace}/${project.name}.git`;
  }

  async getPrimaryDocumentation(
    project: Partial<IReactorProject>
  ): Promise<ReactorProjectDocumentation> {
    // check if the project has properties for primary documentation
    if (project.primaryDocumentation) {
      return {
        id:
          project.primaryDocumentation.id ||
          this.context.utils.hash(project._id.toString()),
        title: project.primaryDocumentation.title || "Primary Documentation",
        url: project.primaryDocumentation.url || "",
        format: project.primaryDocumentation.format || "markdown",
        content: project.primaryDocumentation.content || "",
        created: project.primaryDocumentation.created || new Date(),
        createdBy: project.primaryDocumentation.createdBy || this.context.user,
      };
    }

    if (project.repoPath) {
      // check if project has a repoPath
      // check in the following order for a readme file:
      // 1. README.md
      // 2. README.txt
      // 3. README
      // 4. docs/README.md
      // 5. docs/index.md
      // 6. index.md
      // 7. docs/README.txt
      // 8. docs/index.txt
      // 9. index.txt
      const readmeFiles = [
        "README.md",
        "README.txt",
        "README",
        "docs/README.md",
        "docs/index.md",
        "index.md",
        "docs/README.txt",
        "docs/index.txt",
        "index.txt",
      ];

      for (const file of readmeFiles) {
        const filePath = `${project.repoPath}/${file}`;
        try {
          const content = fs.readFileSync(filePath, "utf8");
          return {
            id: this.context.utils.hash(filePath),
            title: `Source: ${project.name || project.repoPath}`,
            path: filePath,
            format: file.endsWith(".md") ? "markdown" : "text",
            content,
            created: new Date(),
            createdBy: null,
          };
        } catch {
          // ignore errors, continue to next file
        }
      }
    }

    return null;
  }

  async getAdditionalDocumentation(
    project: Partial<IReactorProject>
  ): Promise<ReactorProjectDocumentation[]> {
    const stored = (project.secondaryDocumentation || []).map((doc) => ({
      id: doc.id || this.context.utils.hash(doc.url || doc.title || ""),
      title: doc.title || "Untitled",
      path: doc.path,
      url: doc.url || "",
      format: doc.format || "markdown",
      content: doc.content || "",
      created: doc.created || null,
      updated: doc.updated || null,
      createdBy: doc.createdBy,
    }));
    const primary = await this.getPrimaryDocumentation(project);
    const files = await repositoryDocuments(project.repoPath, {
      webUrl: await this.resolveRepoUrl(project),
      exclude: primary?.path ? [primary.path] : [],
      id: (filePath) => this.context.utils.hash(filePath),
    });
    return [...stored, ...files] as ReactorProjectDocumentation[];
  }

  async detectProjectTypes(
    project: Partial<IReactorProject>
  ): Promise<KnownReactorProjectTypes[]> {
    // Check if the project has a processor that supports it
    let projectTypes: KnownReactorProjectTypes[] = [];
    const { context } = this;
    //Iterate through processors to find a match
    for (const processor of Object.values(this.processors)) {
      if (processor.supportsProject(project)) {
        // check if the processor has a getProjectTypes method
        if (typeof processor.getProjectTypes === "function") {
          const types = processor.getProjectTypes(
            project
          ) as KnownReactorProjectTypes[];
          if (types && types.length > 0) {
            projectTypes = [...projectTypes, ...types];
          }
        } else {
          // log a warning if the processor does not implement getProjectTypes
          context.warn(
            `Processor ${processor.name} does not implement getProjectTypes method`
          );
        }
      }
    }
    return projectTypes;
  }

  /** Processor key of the generic file walker, used only as a fallback. */
  private static readonly FALLBACK_PROCESSOR = "file";

  async detectProjectProcessors(
    project: Partial<IReactorProject>
  ): Promise<IProjectProcessorConfig[]> {
    const processors: IProjectProcessorConfig[] = [];

    // Registered (non-filesystem) sources are configured, not detected
    // (invariant P3): when a project has no repoPath its explicitly configured
    // processors are authoritative, and filesystem probes are never run
    // against it.
    if (!project?.repoPath) {
      const configured = (project?.processors || []).filter(
        (config) => config && (config.processor || config.id)
      );
      if (configured.length > 0) return configured;
    }

    for (const processorKey of Object.keys(this.processors)) {
      // The generic file walker supports every folder, so it would always match.
      // It is only useful when nothing else claimed the project - including it
      // alongside a real processor makes it re-walk the whole tree and take
      // ownership of nodes that processor's analyzers should expand.
      if (processorKey === ReactorProjectServiceImpl.FALLBACK_PROCESSOR) continue;
      const processor = this.processors[processorKey];
      // supportsProject must be cheap and side-effect free; a probe that throws
      // (e.g. an fs probe against a repoPath-less registered source) is treated
      // as "does not support".
      let supported = false;
      try {
        supported = processor.supportsProject(project);
      } catch (probeErr) {
        this.context.warn(
          `detectProjectProcessors: probe ${processorKey} threw for project ${project?.name}: ${(probeErr as Error).message}`
        );
      }
      if (supported) {
        processors.push({
          id: processorKey,
          processor: `${processor.nameSpace}.${processor.name}@${processor.version}`,
        });
      }
    }

    if (processors.length === 0) {
      const fallback = this.processors[ReactorProjectServiceImpl.FALLBACK_PROCESSOR];
      if (fallback?.supportsProject(project)) {
        processors.push({
          id: ReactorProjectServiceImpl.FALLBACK_PROCESSOR,
          processor: `${fallback.nameSpace}.${fallback.name}@${fallback.version}`,
        });
      }
    }

    return processors;
  }

  description?: string;
  tags?: string[];
  toString?(includeVersion?: boolean): string {
    throw new Error("Method not implemented.");
  }

  /**
   * Lists projects. `scope` is an extra Mongo filter ANDed with the query; the
   * GraphQL resolvers pass `projectScopeFilter(context)` (services/reactor/access.ts)
   * so a caller only sees their tenant's projects. Internal callers omit it.
   */
  async getProjects(
    filter?: Partial<PagedFilter>,
    scope?: Record<string, any> | null
  ): Promise<PageReactorProjectResult> {
    let query: any = filter?.comparitor || {};
    const search = filter?.search || "";
    const page = filter?.paging?.page || 1;
    const pageSize = filter?.paging?.pageSize || 10;
    const skip = (page - 1) * pageSize;
    // If search string is specified, add a case-insensitive regex to the query for project name
    if (search && search.trim().length > 0) {
      query = {
        ...query,
        name: { $regex: search, $options: "i" } as any,
      };
    }
    if (filter?.businessUnit && ObjectId.isValid(filter.businessUnit)) {
      query = {
        ...query,
        businessUnit: new ObjectId(filter.businessUnit) as any,
      };
    }
    if (filter?.ownerTeam && ObjectId.isValid(filter.ownerTeam)) {
      query = {
        ...query,
        ownerTeam: new ObjectId(filter.ownerTeam) as any,
      };
    }
    if (filter?.owner && ObjectId.isValid(filter.owner)) {
      query = {
        ...query,
        owner: new ObjectId(filter.owner) as any,
      };
    }
    if (filter?.system && ObjectId.isValid(filter.system)) {
      query = {
        ...query,
        system: new ObjectId(filter.system) as any,
      };
    }
    if (filter?.status) {
      const status = String(filter.status).toUpperCase();
      // A project without a status reads as ACTIVE, so it has to match as one.
      query = {
        ...query,
        projectStatus: status === "ACTIVE" ? { $in: ["ACTIVE", null] } : status,
      };
    }

    if (scope) {
      query = { $and: [query, scope] };
    }

    const total = await ReactorProjectModel.countDocuments(query);
    const projectsRaw = await ReactorProjectModel.find(query, { files: 0 }, { populate: PROJECT_REFERENCES })
      .skip(skip)
      .limit(pageSize)
      .lean();
    const projects: Partial<IReactorProject>[] = projectsRaw.map((p: any) => ({
      ...p,
      id: p._id.toString(),
    }));

    return {
      projects,
      paging: {
        total,
        page,
        pageSize,
        hasNext: skip + projects.length < total,
      },
    };
  }

  async getProjectIds(scope?: Record<string, any> | null): Promise<string[]> {
    const rows = await ReactorProjectModel.find(scope ?? {}, { _id: 1 }).lean<any[]>();
    return rows.map((row) => String(row._id));
  }

  /** Figures over every project in `scope`. A count nobody has reported is null. */
  async getProjectsSummary(scope?: Record<string, any> | null) {
    const rows = await ReactorProjectModel.find(scope ?? {}, { projectStatus: 1 }).lean<any[]>();
    const window = metricsWindow();
    const records = this.context.getService<ReactorProjectRecordService>("reactor.ReactorProjectRecordService@1.0.0");
    const ids = rows.map((row) => String(row._id));
    const [counts, activeIncidents, [newest]] = await Promise.all([
      records.counts(ids, [window]),
      records.count(ids, { kinds: ["INCIDENT"], open: true }),
      records.list(ids, { kinds: ["INCIDENT"], limit: 1 }),
    ]);
    const total = (field: "openPullRequests" | "closedPullRequests"): number | null => {
      const values = [...counts.values()].map(([row]) => row[field]).filter((value): value is number => value !== null);
      return values.length > 0 ? values.reduce((sum, value) => sum + value, 0) : null;
    };
    const days = newest ? Math.floor((Date.now() - new Date(newest.occurredAt).getTime()) / 86_400_000) : null;
    return {
      activeProjects: rows.filter(({ projectStatus }) => !projectStatus || projectStatus === "ACTIVE").length,
      archivedProjects: rows.filter(({ projectStatus }) => projectStatus === "ARCHIVED").length,
      openPullRequests: total("openPullRequests"),
      closedPullRequests: total("closedPullRequests"),
      activeIncidents: newest ? activeIncidents : null,
      incidentFreeDays: activeIncidents > 0 ? 0 : days,
    };
  }

  /**
   * Resolves a project by ObjectId string, FQN, name or repo path. `scope`
   * limits the match as in `getProjects`; a project outside it resolves to null.
   */
  async getProject(
    idOrPath: string,
    scope?: Record<string, any> | null
  ): Promise<Partial<IReactorProject>> {
    let query: any = {};
    if (isObjectId(idOrPath)) {
      query = { _id: new ObjectId(idOrPath) };
    } else {
      query = {
        $or: [{ fqn: idOrPath }, { name: idOrPath }, { repoPath: idOrPath }],
      };
    }
    if (scope) {
      query = { $and: [query, scope] };
    }
    return ReactorProjectModel.findOne(query, undefined, { populate: PROJECT_REFERENCES }).lean<Partial<IReactorProject>>();
  }

  async createProject(
    project: Partial<IReactorProject>
  ): Promise<Partial<IReactorProject>> {
    try {
      // check if the organization and business unit are set
      // if they are we check if they have an id, if not we
      // perform a lookup to see if the business unit and organization
      // exists, if not we create them.
      const organizationService =
        this.context.getService<Reactory.Service.IReactoryOrganizationService>(
          "core.OrganizationService@1.0.0"
        );
      try {
        if (project.organization && !project.organization._id) {
          // check if there is a name set for the organization
          if (project.organization?.name) {
            const org = await organizationService.findWithName(
              project.organization.name
            );
            if (org) {
              project.organization = org;
            } else {
              project.organization = await organizationService.create(
                project.organization.name
              );
            }
          } else {
            throw new Error(
              "Organization name is required to create a project"
            );
          }
        }
      } catch (organizationError) {
        logger.error(
          `Error processing organization for project ${project.name}: ${organizationError.message}`
        );
        throw new Error(
          `Failed to process organization for project ${project.name}: ${organizationError.message}`
        );
      }

      try {
        if (project.businessUnit && !project.businessUnit?._id) {
          // check if there is a name set for the business unit
          if (
            project.businessUnit &&
            (project.businessUnit as Reactory.Models.IBusinessUnit).name
          ) {
            const businessUnit = await organizationService.findBusinessUnit(
              project.organization._id as ObjectId,
              (project.businessUnit as Reactory.Models.IBusinessUnit).name
            );
            if (businessUnit) {
              project.businessUnit = businessUnit;
            } else {
              project.businessUnit =
                await organizationService.createBusinessUnit(
                  project.organization._id as ObjectId,
                  (project.businessUnit as Reactory.Models.IBusinessUnit).name
                );
            }
          } else {
            throw new Error(
              "Business Unit name is required to create a project"
            );
          }
        }
      } catch (businessUnitError) {
        logger.error(
          `Error processing business unit for project ${project.name}: ${businessUnitError.message}`
        );
        throw new Error(
          `Failed to process business unit for project ${project.name}: ${businessUnitError.message}`
        );
      }

      try {
        if (project.ownerTeam && !(project.ownerTeam as any)?._id) {
          // check if there is a name set for the owner team
          if (project.ownerTeam?.name) {
            const team = await organizationService.findTeam(
              project.organization._id as ObjectId,
              project.ownerTeam.name
            );
            if (team) {
              project.ownerTeam = team;
            } else {
              project.ownerTeam = await organizationService.createTeam(
                project.organization._id as ObjectId,
                project.ownerTeam.name
              );
            }
          } else {
            throw new Error("Owner Team name is required to create a project");
          }
        }
      } catch (ownerTeamError) {
        logger.error(
          `Error processing owner team for project ${project.name}: ${ownerTeamError.message}`
        );
        throw new Error(
          `Failed to process owner team for project ${project.name}: ${ownerTeamError.message}`
        );
      }

      if (!project.graphRootId && (project.name || project.fqn)) {
        project.graphRootId = nodeId(projectLogicalKey(project));
      }

      if ((project as any).id && !ObjectId.isValid((project as any).id)) {
        delete (project as any).id;
      }
      if ((project as any)._id && !ObjectId.isValid((project as any)._id)) {
        delete (project as any)._id;
      }

      const created = await ReactorProjectModel.create(project);
      // Return a plain object (mirroring getProject/updateProject which use
      // .lean()). A raw Mongoose document loses all of its fields when spread
      // ({ ...doc }), which the processing pipeline does — leaving name,
      // repoPath, etc. undefined and producing an empty graph.
      const plain = created.toObject() as Partial<IReactorProject>;
      plain.id = created._id?.toString();
      return plain;
    } catch (error) {
      logger.error(`Error creating project: ${error.message}`);
      throw new Error(`Failed to create project: ${error.message}`);
    }
  }

  async updateProject(
    idOrPath: string,
    updates: Partial<IReactorProject>
  ): Promise<Partial<IReactorProject>> {
    let query: any = {};
    if (isObjectId(idOrPath)) {
      query = { _id: new ObjectId(idOrPath) };
    } else {
      query = {
        $or: [{ fqn: idOrPath }, { name: idOrPath }, { repoPath: idOrPath }],
      };
    }
    const updated = await ReactorProjectModel.findOneAndUpdate(query, updates, {
      new: true,
    }).lean();
    return updated as Partial<IReactorProject>;
  }

  /**
   * Where the project's source can be browsed: its own `repoUrl`, else the
   * `origin` remote of its checkout. Null when neither is known; an address
   * guessed from the project's name would point at somebody else's repository.
   */
  async resolveRepoUrl(project: Partial<IReactorProject>): Promise<string | null> {
    if (project.repoUrl) return project.repoUrl;
    return (await gitRepository.info(project.repoPath))?.webUrl ?? null;
  }

  async deleteProject(idOrPath: string): Promise<boolean> {
    let query: any = {};
    if (isObjectId(idOrPath)) {
      query = { _id: new ObjectId(idOrPath) };
    } else {
      query = {
        $or: [{ fqn: idOrPath }, { name: idOrPath }, { repoPath: idOrPath }],
      };
    }
    const project = await ReactorProjectModel.findOne(query).lean();
    const result = await ReactorProjectModel.deleteOne(query);

    if (project) {
      try {
        await this.context
          .getService<any>("reactor.ReactorProjectRecordService@1.0.0")
          ?.removeProject(project._id);
      } catch (err) {
        logger.warn(`Error deleting records for project ${project.name}: ${(err as Error).message}`);
      }

      // Clean up associated graph perspectives
      try {
        await ReactorGraphPerspectiveModel.deleteMany({
          $or: [
            { projectId: project._id?.toString() },
            { projectId: (project as any).id },
            { name: project.name },
            { name: project.fqn },
          ],
        });
      } catch (err) {
        logger.warn(`Error deleting perspectives for project ${project.name}: ${(err as Error).message}`);
      }

      // Clean up search index for this project
      try {
        const searchService = this.context.getService<Reactory.Service.ISearchService>("core.ReactorySearchService@1.0.0");
        if (searchService) {
          const indexName = `reactor_graph_${project.nameSpace}_${project.name}`;
          await searchService.deleteIndex(indexName);
        }
      } catch {
        // ignore if index does not exist
      }
    }

    return result.deletedCount > 0;
  }

  async catalogProject(
    projectSpec: Partial<IReactorProject>
  ): Promise<Partial<IReactorProject>> {
    if (!projectSpec.repoPath && !projectSpec.repoUrl && !projectSpec.source) {
      // The async catalog workflow addresses projects by id/name only — a
      // registered external source resolves here and carries its own source
      // spec; anything unresolvable (or resolvable but source-less) still throws.
      const addressedBy =
        (projectSpec.id && String(projectSpec.id)) ||
        projectSpec.fqn ||
        (projectSpec.nameSpace && projectSpec.name
          ? `${projectSpec.nameSpace}.${projectSpec.name}@${projectSpec.version || "1.0.0"}`
          : undefined);
      const existing = addressedBy ? await this.getProject(addressedBy) : null;
      if (!existing || (!existing.repoPath && !existing.repoUrl && !existing.source)) {
        throw new Error(
          "Project must have a repoPath, repoUrl or source to be cataloged"
        );
      }
    }

    // Helper to update an existing project
    const updateProjectFields = async (
      project: Partial<IReactorProject>,
      spec: Partial<IReactorProject>
    ) => {
      Object.keys(spec).forEach((key) => {
        if (spec[key] !== undefined) {
          project[key] = spec[key];
        }
      });

      const organizationService =
        this.context.getService<Reactory.Service.IReactoryOrganizationService>(
          "core.OrganizationService@1.0.0"
        );

      try {
        // validate the lookup / referenced fields that they have are set correctly.
        if (spec.organization && spec.organization.name) {
          const org = await organizationService.findWithName(
            spec.organization.name
          );
          if (org) {
            project.organization = org;
          } else {
            project.organization = await organizationService.create(
              spec.organization.name
            );
          }
        } else {
          delete spec.organization; // Remove organization if not set
        }
      } catch (organizationError) {
        logger.error(
          `Error processing organization for project ${project.name}: ${organizationError.message}`
        );
        throw new Error(
          `Failed to process organization for project ${project.name}: ${organizationError.message}`
        );
      }

      try {
        if (spec.ownerTeam && spec.ownerTeam.name) {
          const team = await organizationService.findTeam(
            project?.organization._id as ObjectId,
            spec.ownerTeam.name
          );
          if (team) {
            project.ownerTeam = team;
          } else {
            project.ownerTeam = await organizationService.createTeam(
              project.organization._id as ObjectId,
              spec.ownerTeam.name
            );
          }
        } else {
          delete spec.ownerTeam; // Remove ownerTeam if not set
        }
      } catch (ownerTeamError) {
        logger.error(
          `Error processing owner team for project ${project.name}: ${ownerTeamError.message}`
        );
        throw new Error(
          `Failed to process owner team for project ${project.name}: ${ownerTeamError.message}`
        );
      }

      try {
        if (
          spec.businessUnit &&
          (spec.businessUnit as Reactory.Models.IBusinessUnit).name
        ) {
          const businessUnit = await organizationService.findBusinessUnit(
            project.organization._id as ObjectId,
            (spec.businessUnit as Reactory.Models.IBusinessUnit).name
          );
          if (businessUnit) {
            project.businessUnit = businessUnit;
          } else {
            project.businessUnit = await organizationService.createBusinessUnit(
              project.organization._id as ObjectId,
              (spec.businessUnit as Reactory.Models.IBusinessUnit).name
            );
          }
        } else {
          delete spec.businessUnit; // Remove businessUnit if not set
        }
      } catch (businessUnitError) {
        logger.error(
          `Error processing business unit for project ${project.name}: ${businessUnitError.message}`
        );        
      }

      project.updated = new Date();
      project.graphRootId = nodeId(projectLogicalKey(project));
      // Detect published package names
      if (!project.publishedPackages || project.publishedPackages.length === 0) {
        const pkgs = new Set<string>();
        if (project.name) pkgs.add(project.name);
        if (project.repoPath) {
          try {
            const pkgJsonPath = path.join(project.repoPath, "package.json");
            if (fs.existsSync(pkgJsonPath)) {
              const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, "utf-8"));
              if (pkgJson.name) pkgs.add(pkgJson.name);
            }
          } catch {
            // ignore
          }
        }
        project.publishedPackages = Array.from(pkgs);
      }
      // Only determine type/subtypes/processor for local path
      if (spec.repoPath && !spec.repoUrl) {
        project.projectTypes = await this.detectProjectTypes(project);
        const processors = await this.detectProjectProcessors(project);
        if (processors && processors.length > 0) {
          project.processors = processors;
        }
      }
      return project;
    };

    // Helper to create a new project
    const createNewProject = async (spec: Partial<IReactorProject>) => {
      const now = new Date();
      const { id, _id, ...cleanSpec } = spec as any;
      const newProj: Partial<IReactorProject> = {
        ...cleanSpec,
        ...(id && ObjectId.isValid(id) ? { id } : {}),
        ...(_id && ObjectId.isValid(_id) ? { _id } : {}),
        name:
          spec.name ||
          (spec.repoPath ? spec.repoPath.split("/").pop() : undefined),
        fqn: `${spec.nameSpace}.${
          spec.name || (spec.repoPath ? spec.repoPath.split("/").pop() : "")
        }@${spec.version || "unknown"}`,
        created: now,
        updated: now,
      };
      newProj.graphRootId = nodeId(projectLogicalKey(newProj));
      if (!newProj.publishedPackages || newProj.publishedPackages.length === 0) {
        const pkgs = new Set<string>();
        if (newProj.name) pkgs.add(newProj.name);
        if (newProj.repoPath) {
          try {
            const pkgJsonPath = path.join(newProj.repoPath, "package.json");
            if (fs.existsSync(pkgJsonPath)) {
              const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, "utf-8"));
              if (pkgJson.name) pkgs.add(pkgJson.name);
            }
          } catch {
            // ignore
          }
        }
        newProj.publishedPackages = Array.from(pkgs);
      }
      return this.createProject(newProj);
    };

    let project: Partial<IReactorProject> = null;
    // Prefer repoPath for lookup, else repoUrl; registered (source-only)
    // projects are looked up by fqn.
    const lookupKey =
      projectSpec.repoPath ||
      projectSpec.repoUrl ||
      (projectSpec.id ? String(projectSpec.id) : undefined) ||
      projectSpec.fqn ||
      (projectSpec.nameSpace && projectSpec.name
        ? `${projectSpec.nameSpace}.${projectSpec.name}@${projectSpec.version || "1.0.0"}`
        : undefined);
    project = await this.getProject(lookupKey);

    if (project) {
      project = await updateProjectFields(project, projectSpec);
    } else {
      project = await createNewProject(projectSpec);
      // New projects go straight to processing; detect their type/processors
      // here (updateProjectFields already does this for existing projects).
      if (project.repoPath && !project.repoUrl) {
        project.projectTypes = await this.detectProjectTypes(project);
        const processors = await this.detectProjectProcessors(project);
        if (processors && processors.length > 0) {
          project.processors = processors;
        }
      }
    }

    // Process the project with all applicable processors
    project = await this.processProject(project);
    project.lastSync = new Date();

    // Handle submodules
    if (project.submodules && project.submodules.length > 0) {
      this.context.info(`Cataloging ${project.submodules.length} detected submodules for project: ${project.name}`);
      const subprojects: Partial<IReactorProject>[] = [];
      for (const subPath of project.submodules) {
        try {
          const subName = path.basename(subPath);
          const subSpec: Partial<IReactorProject> = {
            name: `${project.name}-${subName}`,
            nameSpace: project.nameSpace,
            version: project.version,
            repoPath: subPath,
            projectStatus: 'ACTIVE' as any,
            organization: project.organization,
            businessUnit: project.businessUnit,
            ownerTeam: project.ownerTeam,
            tags: [...(project.tags || []), "submodule", project.name],
          };
          
          const subproject = await this.catalogProject(subSpec);
          subprojects.push(subproject);
        } catch (err) {
          this.context.error(`Failed to catalog submodule at ${subPath}: ${(err as Error).message}`);
        }
      }
      
      // Link the subprojects as dependencies of the parent project
      if (!project.dependencies) {
        project.dependencies = [];
      }
      for (const sub of subprojects) {
        if (!project.dependencies.some((dep: any) => dep.id === sub.id || dep.fqn === sub.fqn)) {
          project.dependencies.push(sub as IReactorProject);
        }
      }
    }

    // Persist the processed project. Strip immutable / derived identity fields
    // from the update payload so Mongo does not reject the write, and await the
    // result so any failure is caught here rather than surfacing as an opaque
    // rejection to the caller.
    const projectId = `${project._id || project.id}`;
    try {
      const { _id, id, ...updates } = project as Partial<IReactorProject> & {
        _id?: any;
        id?: any;
      };
      // Cataloging can take minutes. Write back only what it decides, so a
      // report or an edit that arrived meanwhile is not undone.
      for (const field of FIELDS_OWNED_ELSEWHERE) {
        if (projectSpec[field] === undefined) delete (updates as any)[field];
      }
      const saved = await this.updateProject(projectId, updates);
      return saved || project;
    } catch (error) {
      this.context.error(
        `Error saving processed project ${project.name} (${projectId}): ${error.message}\n${error.stack || ""}`
      );
      return project; // Return the project even if the final save fails
    }
  }
  /**
   * Function checks all the processors for the project and runs the
   * process method for each processor that supports the project.
   * @param project
   */
  async processProject(
    project: Partial<IReactorProject>,
    opts?: any
  ): Promise<Partial<IReactorProject>> {
    if (!project || (!project.repoPath && !project.source)) {
      throw new Error("Project must have a repoPath or source to be processed");
    }

    const { project: processedProject } = await runProcessorsForProject({
      project,
      getProcessor: (idOrFqn) => {
        if (this.processors[idOrFqn]) return this.processors[idOrFqn];
        for (const [key, proc] of Object.entries(this.processors)) {
          if (
            `${proc.nameSpace}.${proc.name}@${proc.version}` === idOrFqn ||
            proc.name.toLowerCase().startsWith(idOrFqn.toLowerCase()) ||
            idOrFqn.toLowerCase().includes(key.toLowerCase())
          ) {
            return proc;
          }
        }
        return this.context.getService<IProjectProcessor>(idOrFqn);
      },
      detectFqns: async () => {
        const detected = await this.detectProjectProcessors(project);
        return (detected || []).map((d) => d.processor || d.id).filter(Boolean);
      },
      opts,
      onAfterAll: async (pid) => {
        const graph = this.context.getService<any>("reactor.SystemGraphManager@1.0.0");
        if (graph?.linkExternalProjects) {
          await graph.linkExternalProjects(pid);
        }
        // Cross-domain ticket linking (Providers Session 04): resource URLs +
        // tasksUrl against registered Jira sources.
        if (graph?.linkTicketMentions) {
          try {
            await graph.linkTicketMentions(pid);
          } catch (linkErr) {
            this.context.warn(
              `linkTicketMentions failed for project ${pid}: ${(linkErr as Error).message}`
            );
          }
        }
      },
      log: this.context,
    });

    return processedProject;
  }

  async determineProjectType(
    project: Partial<IReactorProject>
  ): Promise<KnownReactorProjectTypes[]> {
    return this.detectProjectTypes(project);
  }

  async getProjectByGraphRootId(id: number): Promise<Partial<IReactorProject>> {
    if (id === undefined || id === null) return null;
    const numericId = typeof id === 'number' ? id : Number(id);
    if (isNaN(numericId)) return null;

    const project = await ReactorProjectModel.findOne({ graphRootId: numericId }, {
      _id: 1,
      graphRootId: 1,
      fqn: 1,
      name: 1,
      nameSpace: 1,
      version: 1,
      repoPath: 1,
      repoUrl: 1,
      source: 1,
      projectTypes: 1,
      lastSync: 1,
      description: 1,
      tasksUrl: 1,
      primaryDocumentation: 1,
      secondaryDocumentation: 1,
      primarySlackChannel: 1,
      secondarySlackChannels: 1,
      dependencies: 1,
      pathSpecs: 1,
      files: 1,
      deployments: 1,
      dashboards: 1,
      processor: 1,
      processorOptions: 1,
      processors: 1,
      ownerTeam: 1,
      teams: 1,
      engineers: 1,
      activeBranch: 1,
      mainBranch: 1,
      branches: 1,
      tags: 1,
    }, {
      populate: [
        'businessUnit',
        'organization',
        'ownerTeam',
        'teams',
      ],
    }).lean() as Partial<IReactorProject>;

    if (project) {
      return {
        ...project,
        id: (project as any)._id?.toString() || project.id,
      };
    }

    // Lazy backfill: If not found by graphRootId, check if any project matches when computing nodeId(projectLogicalKey(p)).
    const unindexed = await ReactorProjectModel.find({
      $or: [{ graphRootId: { $exists: false } }, { graphRootId: null }],
    }).lean();

    for (const candidate of unindexed) {
      const rootId = nodeId(projectLogicalKey(candidate as any));
      if (rootId === numericId) {
        // Lazy backfill: set graphRootId
        await ReactorProjectModel.updateOne(
          { _id: candidate._id },
          { $set: { graphRootId: rootId } }
        );
        return {
          ...candidate,
          id: candidate._id?.toString(),
          graphRootId: rootId,
        } as Partial<IReactorProject>;
      }
    }

    return null;
  }

  async getProjectForCatalogNode(node: any): Promise<Partial<IReactorProject>> {
    if (!node || node.id === undefined || node.id === null) return null;
    const numId = typeof node.id === 'number' ? node.id : Number(node.id);
    if (!isNaN(numId)) {
      const byRoot = await this.getProjectByGraphRootId(numId);
      if (byRoot) return byRoot;
    }
    if (typeof node.id === 'string' && ObjectId.isValid(node.id)) {
      return this.getProject(node.id);
    }
    return null;
  }

  async sync(project: IReactorProject): Promise<IReactorProject> {
    // Re-run processing (which persists nodes/edges and indexes searchables)
    // and stamp the sync time.
    const processed = (await this.processProject(project)) as IReactorProject;
    processed.lastSync = new Date();
    if (processed._id || processed.id) {
      await this.updateProject(`${processed._id || processed.id}`, {
        lastSync: processed.lastSync,
      });
    }
    return processed;
  }

  async index(project: IReactorProject): Promise<IReactorProject> {
    // Indexing == running the processors' process() pipeline, which builds and
    // persists the graph nodes/edges and writes searchables to the index.
    return (await this.processProject(project)) as IReactorProject;
  }

  async indexProjectSearch(params: { projectId?: string; repoPath?: string; id?: string }): Promise<any> {
    const key = params?.id || params?.projectId || params?.repoPath;
    if (!key) {
      this.context.warn("indexProjectSearch called with no projectId or repoPath");
      return { status: "SKIPPED", reason: "Missing projectId and repoPath" };
    }

    let project = await this.getProject(key);
    if (!project && params?.repoPath) {
      project = {
        id: params.projectId || params.id,
        repoPath: params.repoPath,
      };
    }

    if (!project) {
      this.context.warn(`indexProjectSearch: project not found for key "${key}"`);
      return { status: "FAILED", reason: `Project not found for key ${key}` };
    }

    const processed = await this.processProject(project);
    return {
      status: "COMPLETED",
      projectId: processed.id || params?.projectId || params?.id,
      name: processed.name,
      lastSync: new Date(),
    };
  }

  async spawnCatalogWorkflow(params: {
    folder?: string;
    projectId?: string;
    repoPath?: string;
    repoUrl?: string;
    name?: string;
    nameSpace?: string;
    version?: string;
    chatSessionId?: string;
  }): Promise<any> {
    const workflowService = this.context.getService('core.ReactoryWorkflowService@1.0.0') as any;
    if (!workflowService) {
      throw new Error('core.ReactoryWorkflowService@1.0.0 is not available in the context');
    }

    if (!workflowService.workflowRunner || !workflowService.workflowRunner.isInitialized()) {
      await workflowService.onStartup();
    }

    const fqn = 'reactor.CatalogProjectFolder@1.0.0';
    const inputs = {
      folder: params.folder || params.repoPath,
      projectId: params.projectId,
      repoPath: params.repoPath || params.folder,
      repoUrl: params.repoUrl,
      name: params.name,
      nameSpace: params.nameSpace || 'reactory',
      version: params.version || '1.0.0',
      chatSessionId: params.chatSessionId,
    };

    const result = await workflowService.workflowRunner.startWorkflow(fqn, '1.0.0', inputs, this.context);
    return result;
  }

  async enqueueCatalog(
    projectId: string,
    opts: { forceFull?: boolean; runId?: string } = {}
  ): Promise<{ jobId: string; message?: string }> {
    const project = await this.getProject(projectId);
    if (!project) {
      throw new Error(`Project not found: ${projectId}`);
    }

    const projId = `${project._id || project.id || projectId}`;

    // Idempotency: if already running and not forceFull, return existing jobId
    if (project.indexingJobId && !opts.forceFull) {
      const existingStatus = await this.getCatalogJobStatus(project.indexingJobId);
      if (existingStatus.status === 'RUNNING' || existingStatus.status === 'PENDING') {
        return {
          jobId: project.indexingJobId,
          message: 'Catalog job already running for project',
        };
      }
    }

    const runId = opts.runId || randomUUID();
    let jobId: string;

    const workflowService = this.context.getService<any>('core.ReactoryWorkflowService@1.0.0');

    const fqn = 'reactor.CatalogProjectGraph@1.0.0';
    const inputs = {
      projectId: projId,
      name: project.name,
      nameSpace: project.nameSpace || 'reactory',
      version: project.version || '1.0.0',
      repoPath: project.repoPath,
      repoUrl: project.repoUrl,
      forceFull: opts.forceFull ?? false,
      runId,
    };

    if (workflowService) {
      if (workflowService.workflowRunner && !workflowService.workflowRunner.isInitialized()) {
        try {
          await workflowService.onStartup();
        } catch {
          // ignore
        }
      }

      if (workflowService.workflowRunner) {
        jobId = await workflowService.workflowRunner.startWorkflow(fqn, '1.0.0', inputs, this.context);
      } else if (typeof workflowService.startWorkflow === 'function') {
        const instance = await workflowService.startWorkflow(fqn, { input: inputs });
        jobId = instance?.id || instance?.instanceId;
      }
    }

    if (!jobId) {
      jobId = randomUUID();
    }

    // Persist indexingJobId onto project
    try {
      await this.updateProject(projId, { indexingJobId: jobId } as any);
    } catch {
      // best-effort
    }

    return {
      jobId,
      message: 'Catalog job accepted',
    };
  }

  // ---- External source management (Providers Session 07) --------------------

  /**
   * Resolves the registered external provider owning an identity scheme
   * ('jira' → JiraGraphProvider, 'db' → DatabaseGraphProvider, ...).
   */
  getExternalSourceProvider(scheme: string): IProjectProcessor | null {
    for (const proc of Object.values(this.processors)) {
      const anyProc = proc as any;
      if (typeof anyProc.sourceScheme === "function" && anyProc.sourceScheme() === scheme) {
        return proc;
      }
    }
    return null;
  }

  /**
   * Registers (creates or updates) an external source as a ReactorProject with
   * a `source` spec and explicit processor config (invariant P3: registered,
   * never detected). Validates that the scheme has a provider and that the
   * settingKey (when given) resolves for the active partner — the setting's
   * VALUE is never read into logs or the project record (invariant P2).
   */
  async registerExternalSource(input: {
    nameSpace: string;
    name: string;
    version?: string;
    scheme: string;
    sourceKey: string;
    settingKey?: string;
    options?: any;
    syncSchedule?: string;
    /** Tenant that owns the source; stamped on a new record only. */
    client?: unknown;
  }): Promise<Partial<IReactorProject>> {
    const { nameSpace, name, scheme, sourceKey } = input;
    if (!nameSpace || !name) throw new Error("registerExternalSource requires nameSpace and name");
    if (!scheme || !sourceKey) throw new Error("registerExternalSource requires scheme and sourceKey");

    const provider = this.getExternalSourceProvider(scheme);
    if (!provider) {
      throw new Error(
        `No external graph provider is registered for scheme '${scheme}'. Available schemes: ${this.listExternalSchemes().join(", ") || "none"}`
      );
    }

    if (input.settingKey) {
      const setting = (this.context?.partner as any)?.getSetting?.(input.settingKey);
      if (!setting) {
        throw new Error(
          `Setting '${input.settingKey}' does not resolve for partner '${this.context?.partner?.key || "unknown"}'. Configure the connection/credential setting before registering the source.`
        );
      }
    }

    if (input.syncSchedule) {
      try {
        CronExpressionParser.parse(input.syncSchedule);
      } catch (cronErr) {
        throw new Error(`Invalid syncSchedule cron expression '${input.syncSchedule}': ${(cronErr as Error).message}`);
      }
    }

    const version = input.version || "1.0.0";
    const source = {
      scheme,
      sourceKey,
      settingKey: input.settingKey,
      options: input.options,
      syncSchedule: input.syncSchedule,
    };
    const processorFqn = `${(provider as any).nameSpace}.${(provider as any).name}@${(provider as any).version}`;
    const spec: Partial<IReactorProject> = {
      nameSpace,
      name,
      version,
      fqn: `${nameSpace}.${name}@${version}`,
      source: source as any,
      processors: [{ id: scheme, processor: processorFqn }],
      projectTypes: provider.getProjectTypes({ source } as any) || [],
    };

    const existing = await this.getProject(spec.fqn as string);
    if (existing) {
      const projectId = String(existing._id || existing.id);
      const updated = await this.updateProject(projectId, spec);
      this.context.info(
        `registerExternalSource: updated ${scheme} source ${spec.fqn} (${projectId})`
      );
      return updated || { ...existing, ...spec };
    }

    spec.graphRootId = nodeId(projectLogicalKey(spec));
    if (input.client) (spec as any).client = input.client;
    const created = await this.createProject(spec);
    this.context.info(`registerExternalSource: registered ${scheme} source ${spec.fqn}`);
    return created;
  }

  /** Schemes for which an external provider is registered. */
  listExternalSchemes(): string[] {
    const schemes: string[] = [];
    for (const proc of Object.values(this.processors)) {
      const anyProc = proc as any;
      if (typeof anyProc.sourceScheme === "function") schemes.push(anyProc.sourceScheme());
    }
    return schemes;
  }

  /**
   * Lists registered external sources with their sync state. `scope` limits
   * the list as in `getProjects`.
   */
  async listExternalSources(
    scope?: Record<string, any> | null
  ): Promise<Array<Partial<IReactorProject>>> {
    try {
      const sources: Record<string, any> = {
        source: { $exists: true, $ne: null },
        "source.scheme": { $exists: true, $ne: null },
      };
      return ((await ReactorProjectModel.find(scope ? { $and: [sources, scope] } : sources)
        .select({
          _id: 1, name: 1, nameSpace: 1, version: 1, fqn: 1, source: 1,
          lastSync: 1, indexingJobId: 1, projectStatus: 1, graphRootId: 1,
        })
        .lean()) as unknown as Partial<IReactorProject>[]) || [];
    } catch (err) {
      this.context.warn(`listExternalSources failed: ${(err as Error).message}`);
      return [];
    }
  }

  /**
   * Removes a registered external source: the project record is **archived**
   * (kept for audit), while its graph nodes/edges and search index are purged
   * by default (`purgeGraph: false` keeps the last snapshot browsable).
   */
  async removeExternalSource(
    idOrFqn: string,
    opts: { purgeGraph?: boolean } = {}
  ): Promise<{ archived: boolean; nodesDeleted: number; edgesDeleted: number }> {
    const project = await this.getProject(idOrFqn);
    if (!project || !project.source) {
      throw new Error(`External source not found: ${idOrFqn}`);
    }
    const projectId = String(project._id || project.id);

    await this.updateProject(projectId, { projectStatus: "ARCHIVED" } as any);

    let nodesDeleted = 0;
    let edgesDeleted = 0;
    if (opts.purgeGraph !== false) {
      try {
        const [n, e] = await Promise.all([
          ReactorNodeModel.deleteMany({ projectId }),
          ReactorNodeLinkModel.deleteMany({ projectId }),
        ]);
        nodesDeleted = n?.deletedCount || 0;
        edgesDeleted = e?.deletedCount || 0;
      } catch (err) {
        this.context.warn(`removeExternalSource: graph purge failed: ${(err as Error).message}`);
      }
      try {
        const searchService = this.context.getService<Reactory.Service.ISearchService>(
          "core.ReactorySearchService@1.0.0"
        );
        if (searchService) {
          await searchService.deleteIndex(`reactor_graph_${project.nameSpace}_${project.name}`);
        }
      } catch {
        // index may not exist
      }
    }
    this.context.info(
      `removeExternalSource: archived ${project.fqn} (purge=${opts.purgeGraph !== false}, nodes=${nodesDeleted}, edges=${edgesDeleted})`
    );
    return { archived: true, nodesDeleted, edgesDeleted };
  }

  /**
   * External sources whose `syncSchedule` cron has an occurrence between their
   * last sync and `now`. Sources without a schedule are never "due" (sync them
   * explicitly or at registration).
   */
  async getDueExternalSources(now: Date = new Date()): Promise<Partial<IReactorProject>[]> {
    const sources = await this.listExternalSources();
    const due: Partial<IReactorProject>[] = [];
    for (const src of sources) {
      if ((src as any).projectStatus === "ARCHIVED") continue;
      const schedule = src.source?.syncSchedule;
      if (!schedule) continue;
      try {
        const anchor = src.lastSync ? new Date(src.lastSync) : new Date(0);
        const next = CronExpressionParser.parse(schedule, { currentDate: anchor })
          .next()
          .toDate();
        if (next.getTime() <= now.getTime()) due.push(src);
      } catch (err) {
        this.context.warn(
          `getDueExternalSources: bad cron '${schedule}' on ${src.fqn}: ${(err as Error).message}`
        );
      }
    }
    return due;
  }

  /**
   * Enqueues catalog jobs for every due external source (idempotent — an
   * already-running job is returned, not duplicated; session 09 semantics).
   * Invoke from the SyncExternalSources workflow, a scheduler, or the
   * ReactorSyncExternalSources mutation.
   */
  async syncDueExternalSources(
    now: Date = new Date()
  ): Promise<{ enqueued: Array<{ projectId: string; fqn?: string; jobId: string }> }> {
    const due = await this.getDueExternalSources(now);
    const enqueued: Array<{ projectId: string; fqn?: string; jobId: string }> = [];
    for (const src of due) {
      const projectId = String(src._id || src.id);
      try {
        const { jobId } = await this.enqueueCatalog(projectId, {});
        enqueued.push({ projectId, fqn: src.fqn, jobId });
      } catch (err) {
        this.context.warn(
          `syncDueExternalSources: enqueue failed for ${src.fqn}: ${(err as Error).message}`
        );
      }
    }
    if (enqueued.length > 0) {
      this.context.info(
        `syncDueExternalSources: enqueued ${enqueued.length} source sync(s): ${enqueued.map((e) => e.fqn).join(", ")}`
      );
    }
    return { enqueued };
  }

  async getCatalogJobStatus(jobId: string): Promise<ReactorCatalogJobStatus> {
    if (!jobId) {
      return {
        jobId: '',
        status: 'FAILED',
        error: 'jobId is required',
        message: 'jobId is required',
      };
    }

    const workflowService = this.context.getService<any>('core.ReactoryWorkflowService@1.0.0');
    let instance: any = null;

    if (workflowService?.workflowRunner) {
      instance = workflowService.workflowRunner.getWorkflowInstance(jobId);
      if (!instance && workflowService.workflowRunner.getLifecycleManager) {
        instance = workflowService.workflowRunner.getLifecycleManager().getWorkflowInstance(jobId);
      }
    }
    if (!instance && workflowService?.getWorkflowInstance) {
      try {
        instance = await workflowService.getWorkflowInstance(jobId);
      } catch {
        // not found
      }
    }

    if (!instance) {
      return {
        jobId,
        status: 'COMPLETE',
        message: `Workflow instance ${jobId} not in active memory`,
      };
    }

    let status: 'PENDING' | 'RUNNING' | 'COMPLETE' | 'FAILED' = 'RUNNING';
    const rawStatus = typeof instance.status === 'string' ? instance.status.toUpperCase() : instance.status;

    if (
      rawStatus === 0 ||
      rawStatus === 'PENDING' ||
      rawStatus === 4 ||
      rawStatus === 'SUSPENDED' ||
      rawStatus === 'PAUSED'
    ) {
      status = 'PENDING';
    } else if (rawStatus === 1 || rawStatus === 'RUNNING' || rawStatus === 'RUNNABLE') {
      status = 'RUNNING';
    } else if (rawStatus === 2 || rawStatus === 'COMPLETE' || rawStatus === 'COMPLETED') {
      status = 'COMPLETE';
    } else if (
      rawStatus === 3 ||
      rawStatus === 'TERMINATED' ||
      rawStatus === 'FAILED' ||
      rawStatus === 'CANCELLED'
    ) {
      status = 'FAILED';
    }

    const error = instance.error
      ? (instance.error.message || String(instance.error))
      : (instance.errors && instance.errors[0]) || undefined;

    return {
      jobId,
      status,
      message: `Job is ${status.toLowerCase()}`,
      error,
      startedAt: instance.startedAt || instance.startTime,
      completedAt: instance.completedAt || instance.endTime,
    };
  }

  async getPublishedPackagesIndex(): Promise<Map<string, { projectId: string; graphRootId: number; name: string; fqn: string }>> {
    const publisherMap = new Map<string, { projectId: string; graphRootId: number; name: string; fqn: string }>();
    const paged = await this.getProjects({ paging: { page: 1, pageSize: 5000 } });
    for (const p of paged.projects || []) {
      const pId = String(p._id || p.id);
      const graphRootId = p.graphRootId || nodeId(projectLogicalKey(p));
      const fqn = p.fqn || `${p.nameSpace}.${p.name}@${p.version || "1.0.0"}`;
      const name = p.name || fqn;

      const pkgs = new Set<string>();
      if (p.name) pkgs.add(p.name);
      if (Array.isArray(p.publishedPackages)) {
        p.publishedPackages.forEach((pkg) => { if (pkg) pkgs.add(pkg); });
      }
      if (p.repoPath) {
        try {
          const pkgJsonPath = path.join(p.repoPath, "package.json");
          if (fs.existsSync(pkgJsonPath)) {
            const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, "utf-8"));
            if (pkgJson.name) pkgs.add(pkgJson.name);
          }
        } catch {
          // ignore
        }
      }

      for (const pkg of pkgs) {
        publisherMap.set(pkg, { projectId: pId, graphRootId, name, fqn });
      }
    }
    return publisherMap;
  }

  async getAttributes(node: any): Promise<ReactorNodeAttributes[]> {
    // Project the node's data essentials as inspectable attributes.
    const attributes: ReactorNodeAttributes[] = [];
    const data = node?.data;
    if (!data || typeof data !== 'object') return attributes;

    const push = (key: string, value: any) => {
      if (value === undefined || value === null || value === '') return;
      attributes.push({
        id: this.context.utils.hash(`${node.id}:${key}`),
        key,
        value: typeof value === 'string' ? value : JSON.stringify(value),
      });
    };

    push('kind', data.kind);
    push('language', data.language);
    push('relativePath', data.relativePath);
    if (data.symlink) {
      push('symlink-target', data.symlink.target);
      push('symlink-broken', data.symlink.broken === true ? 'true' : undefined);
    }
    return attributes;
  }

  

  /** Metrics for one project over a window (see services/projectMetrics). */
  async calculateProjectMetrics(project: Partial<IReactorProject>, startDate?: Date, endDate?: Date): Promise<IReactorProjectMetrics[]> {
    if (!project) return [];
    return this.measureProjects([project], metricsWindow(startDate, endDate));
  }

  /** One row for each project. What is reported about them is read once for all. */
  private async measureProjects(projects: Partial<IReactorProject>[], window: ActivityWindow): Promise<IReactorProjectMetrics[]> {
    const reported = await this.reportedCounts(projects, [window]);
    return Promise.all(
      projects.map(async (project) => {
        const [git, totalEngineers] = await Promise.all([
          gitActivity.read(project.repoPath, window),
          countEngineers(project, loadTeamMembers).catch((error) => {
            logger.warn(`Project metrics: could not count engineers for ${project.name}: ${error?.message ?? error}`);
            return null;
          }),
        ]);
        const people = { totalTeams: teamIds(project).length, totalEngineers };
        return projectMetricsRow(project, window, git, people, reported.get(String(idOf(project)))?.[0]);
      })
    );
  }

  /** Counts from the record store. Metrics from git and teams still work when it cannot be read. */
  private async reportedCounts(projects: Partial<IReactorProject>[], windows: ActivityWindow[]): Promise<Map<string, RecordCounts[]>> {
    const ids = projects.map(idOf).filter((id): id is string => !!id && ObjectId.isValid(id));
    const records = this.context?.getService?.<ReactorProjectRecordService>("reactor.ReactorProjectRecordService@1.0.0");
    if (!records || ids.length === 0) return new Map();
    try {
      return await records.counts(ids, windows);
    } catch (error) {
      logger.warn(`Project metrics: could not read reported records: ${(error as Error)?.message ?? error}`);
      return new Map();
    }
  }

  /**
   * One row for each UTC day of the window. Branch totals, teams and engineers
   * are only known for today, so those are null here; ask for the window.
   */
  private async dailyMetrics(project: Partial<IReactorProject>, window: ActivityWindow): Promise<IReactorProjectMetrics[]> {
    const days = dailyWindows(window);
    const [reported, commits] = await Promise.all([
      this.reportedCounts([project], days),
      gitRepository.commitsIn(project.repoPath, window),
    ]);
    const counts = reported.get(String(idOf(project)));
    const byDay = new Map<string, { commits: number; authors: Set<string> }>();
    for (const commit of commits ?? []) {
      const day = commit.committedAt.toISOString().slice(0, 10);
      const entry = byDay.get(day) ?? { commits: 0, authors: new Set<string>() };
      entry.commits++;
      entry.authors.add(commit.author.email.toLowerCase());
      byDay.set(day, entry);
    }
    return days.map((day, index) => {
      const row = projectMetricsRow(project, day, null, { totalTeams: null, totalEngineers: null }, counts?.[index]);
      const entry = byDay.get(day.start.toISOString().slice(0, 10));
      return {
        ...row,
        date: utcDay(day.start),
        commits: commits ? entry?.commits ?? 0 : null,
        contributors: commits ? entry?.authors.size ?? 0 : null,
      };
    });
  }

  async getProjectMetrics(
    project: Partial<IReactorProject>,
    startDate?: Date,
    endDate?: Date,
    interval?: "WINDOW" | "DAY" | null
  ): Promise<IReactorProjectMetrics[]> {
    if (!project) return [];
    const window = metricsWindow(startDate, endDate);
    return interval === "DAY" ? this.dailyMetrics(project, window) : this.measureProjects([project], window);
  }

  async getMetricsForProjects(
    query: ReactorProjectMetricsQuery,
    scope?: Record<string, any> | null
  ): Promise<IReactorProjectMetrics[]> {
    const filter = metricsProjectFilter(query);
    if (!filter) return [];

    const { projects } = await this.getProjects(
      { comparitor: filter, paging: { page: 1, pageSize: MAX_METRICS_PROJECTS } } as Partial<PagedFilter>,
      scope
    );
    const startDate = query?.startDate ? new Date(query.startDate) : undefined;
    const endDate = query?.endDate ? new Date(query.endDate) : undefined;
    return this.measureProjects(projects, metricsWindow(startDate, endDate));
  }
}

/** Members of the teams a project names by id. */
async function loadTeamMembers(ids: string[]): Promise<TeamRecord[]> {
  const Team = mongoose.models.Team;
  if (!Team || ids.length === 0) return [];
  return Team.find({ _id: { $in: ids.map((id) => new ObjectId(id)) } }, { members: 1 }).lean<TeamRecord[]>();
}

export default ReactorProjectServiceImpl;
