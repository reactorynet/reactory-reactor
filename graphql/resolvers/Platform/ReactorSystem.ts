import {
  mutation,
  query,
  resolver,
  property,
} from "@reactory/server-core/models/graphql/decorators/resolver";
import { PagingResult } from "@reactory/server-core/database/types";
import { ObjectId } from "mongodb";
import { projectScopeFilter, requireAdministrator, requireMember } from "../../../services/reactor/access";
import { deployment } from "../../../services/projectRecords/present";
import { environmentsOf, recordService } from "../../../services/projectRecords/projectStatus";
import type { ReactorProjectService } from "../../../types/service.types";

type ReactorSystem = any;
type ReactorCluster = any;
type ReactorResource = any;
type ReactorPod = any;
type ReactorProjectEnvironment = any;
type ReactorUniverse = any;
type ReactorGalaxy = any;
type ReactorProjectDeployment = any;

type ReactorPagedSystems = { systems: ReactorSystem[]; paging: PagingResult };
type ReactorPagedClusters = { clusters: ReactorCluster[]; paging: PagingResult };
type ReactorPagedResources = { resources: ReactorResource[]; paging: PagingResult };
type ReactorPagedPods = { pods: ReactorPod[]; paging: PagingResult };
type ReactorPagedProjectEnvironments = { projectEnvironments: ReactorProjectEnvironment[]; paging: PagingResult };
type ReactorPagedUniverses = { universes: ReactorUniverse[]; paging: PagingResult };
type ReactorPagedGalaxies = { galaxies: ReactorGalaxy[]; paging: PagingResult };
type ReactorPagedProjectDeployments = { projectDeployments: ReactorProjectDeployment[]; paging: PagingResult };

const projectService = (context: any): ReactorProjectService =>
  context.getService("reactor.ReactorProjectService@1.0.0");

const pageOf = (paging: any) => ({
  page: Math.max(paging?.page || 1, 1),
  pageSize: Math.min(Math.max(paging?.pageSize || 10, 1), 100),
});

const visibleProject = async (context: any, idOrName: string) =>
  idOrName ? projectService(context).getProject(idOrName, projectScopeFilter(context)) : null;

const requiredProject = async (context: any, idOrName: string) => {
  const project = await visibleProject(context, idOrName);
  if (!project) throw new Error("Project not found");
  return project;
};

/** An environment's id is `<project id>:<name>`. */
const environmentProject = (id: string): string => String(id).split(":")[0];

const findEnvironment = async (context: any, project: any, id: string) =>
  (await environmentsOf(context, project)).find((environment) => environment.id === id) ?? null;

const visibleDeployment = async (context: any, id: string) => {
  const row = await recordService(context).find(id);
  return row?.kind === "DEPLOYMENT" && (await visibleProject(context, String(row.project))) ? row : null;
};

/** One item through the reporting path, whose errors become this mutation's error. */
const report = async (context: any, project: any, payload: any) => {
  const result = await recordService(context).ingest(project, payload);
  if (result.failed > 0) throw new Error(result.errors[0].message);
};

const saveEnvironment = async (context: any, project: any, { project: _project, ...environment }: any) => {
  await report(context, project, { source: "reactory", environments: [environment] });
  const saved = await requiredProject(context, String(project._id));
  return (await environmentsOf(context, saved)).find(({ name }) => name === environment.name);
};

const saveDeployment = async (context: any, project: any, { project: _project, ...item }: any, source: string) => {
  await report(context, project, { source, deployments: [item] });
  return deployment(await recordService(context).findReported(project._id, "DEPLOYMENT", source, item.externalId));
};

/**
 * The platform schema. Project deployments and environments are backed by the
 * project record store. The rest are stubs that hold no data yet, but carry the
 * same gates as the rest of the reactor graph so that wiring a real store behind
 * them cannot open it to anonymous callers: reads need a member of the calling
 * application, writes an administrative role (services/reactor/access.ts).
 */
@resolver
class ReactorSystemPlatformResolver {
  // --- Queries ---
  @query("ReactorSystems")
  async ReactorSystems(_: any, args: any, context: any): Promise<ReactorPagedSystems> {
    requireMember(context, "ReactorSystems");
    return { systems: [
     { id: 1, nameSpace: 'reactor', name: "Default", description: "Default Reactor System", version: "1.0.0" },
    ], paging: { total: 0, hasNext: false, page: 0, pageSize: 10 } };
  }

  @query("ReactorSystem")
  async ReactorSystem(_: any, args: { id: number }, context: any): Promise<ReactorSystem | null> {
    requireMember(context, "ReactorSystem");
    return { id: args.id, name: "Stub System" };
  }

  @query("ReactorClusters")
  async ReactorClusters(_: any, args: any, context: any): Promise<ReactorPagedClusters> {
    requireMember(context, "ReactorClusters");
    return { clusters: [], paging: { total: 0, hasNext: false, page: 0, pageSize: 10 } };
  }

  @query("ReactorCluster")
  async ReactorCluster(_: any, args: { id: number }, context: any): Promise<ReactorCluster | null> {
    requireMember(context, "ReactorCluster");
    return { id: args.id, name: "Stub Cluster" };
  }

  @query("ReactorResources")
  async ReactorResources(_: any, args: any, context: any): Promise<ReactorPagedResources> {
    requireMember(context, "ReactorResources");
    return { resources: [], paging: { total: 0, hasNext: false, page: 0, pageSize: 10 } };
  }

  @query("ReactorResource")
  async ReactorResource(_: any, args: { id: number }, context: any): Promise<ReactorResource | null> {
    requireMember(context, "ReactorResource");
    return { id: args.id, name: "Stub Resource" };
  }

  @query("ReactorPods")
  async ReactorPods(_: any, args: any, context: any): Promise<ReactorPagedPods> {
    requireMember(context, "ReactorPods");
    return { pods: [], paging: { total: 0, hasNext: false, page: 0, pageSize: 10 } };
  }

  @query("ReactorPod")
  async ReactorPod(_: any, args: { id: number }, context: any): Promise<ReactorPod | null> {
    requireMember(context, "ReactorPod");
    return { id: args.id, name: "Stub Pod" };
  }

  @query("ReactorProjectEnvironments")
  async ReactorProjectEnvironments(_: any, args: any, context: any): Promise<ReactorPagedProjectEnvironments> {
    requireMember(context, "ReactorProjectEnvironments");
    const { page, pageSize } = pageOf(args.paging);
    if (!args.filter?.project) {
      throw new Error("ReactorProjectEnvironments needs filter.project");
    }
    const project = await visibleProject(context, args.filter.project);
    const name = args.filter.name?.toLowerCase();
    const environments = (project ? await environmentsOf(context, project) : []).filter(
      (environment) =>
        (!name || environment.name.toLowerCase().includes(name)) &&
        (!args.filter.status || environment.status === args.filter.status)
    );
    const skip = (page - 1) * pageSize;
    const projectEnvironments = environments.slice(skip, skip + pageSize);
    return {
      projectEnvironments,
      paging: { total: environments.length, hasNext: skip + projectEnvironments.length < environments.length, page, pageSize },
    };
  }

  @query("ReactorProjectEnvironment")
  async ReactorProjectEnvironment(_: any, args: { id: string }, context: any): Promise<ReactorProjectEnvironment | null> {
    requireMember(context, "ReactorProjectEnvironment");
    const project = await visibleProject(context, environmentProject(args.id));
    return project ? findEnvironment(context, project, args.id) : null;
  }

  @query("ReactorUniverses")
  async ReactorUniverses(_: any, args: any, context: any): Promise<ReactorPagedUniverses> {
    requireMember(context, "ReactorUniverses");
    return { universes: [], paging: { total: 0, hasNext: false, page: 0, pageSize: 10 } };
  }

  @query("ReactorUniverse")
  async ReactorUniverse(_: any, args: { id: number }, context: any): Promise<ReactorUniverse | null> {
    requireMember(context, "ReactorUniverse");
    return { id: args.id, name: "Stub Universe" };
  }

  @query("ReactorGalaxies")
  async ReactorGalaxies(_: any, args: any, context: any): Promise<ReactorPagedGalaxies> {
    requireMember(context, "ReactorGalaxies");
    return { galaxies: [], paging: { total: 0, hasNext: false, page: 0, pageSize: 10 } };
  }

  @query("ReactorGalaxy")
  async ReactorGalaxy(_: any, args: { id: number }, context: any): Promise<ReactorGalaxy | null> {
    requireMember(context, "ReactorGalaxy");
    return { id: args.id, name: "Stub Galaxy" };
  }

  @query("ReactorProjectDeployments")
  async ReactorProjectDeployments(_: any, args: any, context: any): Promise<ReactorPagedProjectDeployments> {
    requireMember(context, "ReactorProjectDeployments");
    const { page, pageSize } = pageOf(args.paging);
    const { project, name, status, environment } = args.filter ?? {};
    const ids = project
      ? [(await visibleProject(context, project))?._id].filter(Boolean)
      : await projectService(context).getProjectIds(projectScopeFilter(context));
    const query = { kinds: ["DEPLOYMENT" as const], title: name, status, environment };
    const skip = (page - 1) * pageSize;
    const [total, rows] = await Promise.all([
      recordService(context).count(ids, query),
      recordService(context).list(ids, { ...query, limit: pageSize, skip }),
    ]);
    return {
      projectDeployments: rows.map(deployment),
      paging: { total, hasNext: skip + rows.length < total, page, pageSize },
    };
  }

  @query("ReactorProjectDeployment")
  async ReactorProjectDeployment(_: any, args: { id: string }, context: any): Promise<ReactorProjectDeployment | null> {
    requireMember(context, "ReactorProjectDeployment");
    const row = await visibleDeployment(context, args.id);
    return row ? deployment(row) : null;
  }

  // --- Mutations ---
  @mutation("ReactorSystemCreate")
  async ReactorSystemCreate(_: any, args: { input: any }, context: any): Promise<ReactorSystem> {
    requireAdministrator(context, "ReactorSystemCreate");
    return { id: 1, ...args.input };
  }

  @mutation("ReactorSystemUpdate")
  async ReactorSystemUpdate(_: any, args: { id: number; input: any }, context: any): Promise<ReactorSystem> {
    requireAdministrator(context, "ReactorSystemUpdate");
    return { id: args.id, ...args.input };
  }

  @mutation("ReactorClusterCreate")
  async ReactorClusterCreate(_: any, args: { input: any }, context: any): Promise<ReactorCluster> {
    requireAdministrator(context, "ReactorClusterCreate");
    return { id: 1, ...args.input };
  }

  @mutation("ReactorClusterUpdate")
  async ReactorClusterUpdate(_: any, args: { id: number; input: any }, context: any): Promise<ReactorCluster> {
    requireAdministrator(context, "ReactorClusterUpdate");
    return { id: args.id, ...args.input };
  }

  @mutation("ReactorResourceCreate")
  async ReactorResourceCreate(_: any, args: { input: any }, context: any): Promise<ReactorResource> {
    requireAdministrator(context, "ReactorResourceCreate");
    return { id: 1, ...args.input };
  }

  @mutation("ReactorResourceUpdate")
  async ReactorResourceUpdate(_: any, args: { id: number; input: any }, context: any): Promise<ReactorResource> {
    requireAdministrator(context, "ReactorResourceUpdate");
    return { id: args.id, ...args.input };
  }

  @mutation("ReactorPodCreate")
  async ReactorPodCreate(_: any, args: { input: any }, context: any): Promise<ReactorPod> {
    requireAdministrator(context, "ReactorPodCreate");
    return { id: 1, ...args.input };
  }

  @mutation("ReactorPodUpdate")
  async ReactorPodUpdate(_: any, args: { id: number; input: any }, context: any): Promise<ReactorPod> {
    requireAdministrator(context, "ReactorPodUpdate");
    return { id: args.id, ...args.input };
  }

  @mutation("ReactorProjectEnvironmentCreate")
  async ReactorProjectEnvironmentCreate(_: any, args: { input: any }, context: any): Promise<ReactorProjectEnvironment> {
    requireAdministrator(context, "ReactorProjectEnvironmentCreate");
    return saveEnvironment(context, await requiredProject(context, args.input.project), args.input);
  }

  @mutation("ReactorProjectEnvironmentUpdate")
  async ReactorProjectEnvironmentUpdate(_: any, args: { id: string; input: any }, context: any): Promise<ReactorProjectEnvironment> {
    requireAdministrator(context, "ReactorProjectEnvironmentUpdate");
    const project = await requiredProject(context, environmentProject(args.id));
    const current = await findEnvironment(context, project, args.id);
    if (!current) throw new Error("Environment not found");
    if (current.name !== args.input.name) throw new Error("An environment cannot be renamed");
    return saveEnvironment(context, project, args.input);
  }

  @mutation("ReactorUniverseCreate")
  async ReactorUniverseCreate(_: any, args: { input: any }, context: any): Promise<ReactorUniverse> {
    requireAdministrator(context, "ReactorUniverseCreate");
    return { id: 1, ...args.input };
  }

  @mutation("ReactorUniverseUpdate")
  async ReactorUniverseUpdate(_: any, args: { id: number; input: any }, context: any): Promise<ReactorUniverse> {
    requireAdministrator(context, "ReactorUniverseUpdate");
    return { id: args.id, ...args.input };
  }

  @mutation("ReactorGalaxyCreate")
  async ReactorGalaxyCreate(_: any, args: { input: any }, context: any): Promise<ReactorGalaxy> {
    requireAdministrator(context, "ReactorGalaxyCreate");
    return { id: 1, ...args.input };
  }

  @mutation("ReactorGalaxyUpdate")
  async ReactorGalaxyUpdate(_: any, args: { id: number; input: any }, context: any): Promise<ReactorGalaxy> {
    requireAdministrator(context, "ReactorGalaxyUpdate");
    return { id: args.id, ...args.input };
  }

  @mutation("ReactorProjectDeploymentCreate")
  async ReactorProjectDeploymentCreate(_: any, args: { input: any }, context: any): Promise<ReactorProjectDeployment> {
    requireAdministrator(context, "ReactorProjectDeploymentCreate");
    const project = await requiredProject(context, args.input.project);
    return saveDeployment(context, project, { ...args.input, externalId: new ObjectId().toHexString(), status: args.input.status ?? "PENDING" }, "reactory");
  }

  @mutation("ReactorProjectDeploymentUpdate")
  async ReactorProjectDeploymentUpdate(_: any, args: { id: string; input: any }, context: any): Promise<ReactorProjectDeployment> {
    requireAdministrator(context, "ReactorProjectDeploymentUpdate");
    const row = await visibleDeployment(context, args.id);
    if (!row) throw new Error("Deployment not found");
    return saveDeployment(context, { _id: row.project }, { ...args.input, externalId: row.externalId }, row.source);
  }
}

export default ReactorSystemPlatformResolver;
