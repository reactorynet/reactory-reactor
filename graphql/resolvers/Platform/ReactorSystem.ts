import {
  mutation,
  query,
  resolver,
  property,
} from "@reactory/server-core/models/graphql/decorators/resolver";
import { PagingResult } from "@reactory/server-core/database/types";
import { requireAdministrator, requireMember } from "../../../services/reactor/access";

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

/**
 * Stubs for the platform schema. They hold no data yet, but carry the same gates
 * as the rest of the reactor graph so that wiring a real store behind them
 * cannot open it to anonymous callers: reads need a member of the calling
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
    return { projectEnvironments: [], paging: { total: 0, hasNext: false, page: 0, pageSize: 10 } };
  }

  @query("ReactorProjectEnvironment")
  async ReactorProjectEnvironment(_: any, args: { id: number }, context: any): Promise<ReactorProjectEnvironment | null> {
    requireMember(context, "ReactorProjectEnvironment");
    return { id: args.id, name: "Stub Project Environment" };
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
    return { projectDeployments: [], paging: { total: 0, hasNext: false, page: 0, pageSize: 10 } };
  }

  @query("ReactorProjectDeployment")
  async ReactorProjectDeployment(_: any, args: { id: number }, context: any): Promise<ReactorProjectDeployment | null> {
    requireMember(context, "ReactorProjectDeployment");
    return { id: args.id, name: "Stub Project Deployment" };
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
    return { id: 1, ...args.input };
  }

  @mutation("ReactorProjectEnvironmentUpdate")
  async ReactorProjectEnvironmentUpdate(_: any, args: { id: number; input: any }, context: any): Promise<ReactorProjectEnvironment> {
    requireAdministrator(context, "ReactorProjectEnvironmentUpdate");
    return { id: args.id, ...args.input };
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
    return { id: 1, ...args.input };
  }

  @mutation("ReactorProjectDeploymentUpdate")
  async ReactorProjectDeploymentUpdate(_: any, args: { id: number; input: any }, context: any): Promise<ReactorProjectDeployment> {
    requireAdministrator(context, "ReactorProjectDeploymentUpdate");
    return { id: args.id, ...args.input };
  }
}

export default ReactorSystemPlatformResolver;
