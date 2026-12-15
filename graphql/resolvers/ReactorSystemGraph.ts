import type ReactorProjectRecordService from "../../services/ReactorProjectRecordService";
import {
  mutation,
  query,
  resolver,
  property,
} from "@reactory/server-core/models/graphql/decorators/resolver";

import {
  AttributeProvider,
  IProjectProcessor,
  type IReactorProject,
  IReactorProjectMetrics,
  type IReactorProjectPathSpec,
  ISystemGraphManager,
  PageReactorProjectResult,
  ReactorNodeAttributes,
  ReactorProjectDocumentation,
  ReactorProjectMetricsQuery,
  ReactorProjectService,
  ReactorProjectStatus,
} from "@reactory/server-modules/reactory-reactor/types/service.types";
import { ObjectId } from "mongodb";
import {
  PagingRequest,
  PagingResult,
} from "@reactory/server-core/database/types";
import {
  type ReactorNode,
  ReactorNodeType,
  ReactorNodeCategory,
  type ReactorNodeLink,
  ReactorLinkType,
} from "@reactory/server-modules/reactory-reactor/types/model.types";
import { nodeId } from "@reactory/server-modules/reactory-reactor/services/graph/GraphIdentity";

import OBJID from "@reactory/server-core/utils/ObjectId";
import { publicNode } from "../../services/SystemGraphManager";
import {
  projectScopeFilter,
  requireAdministrator,
  requireMember,
  tenantClientId,
} from "../../services/reactor/access";

interface PagedNodes {
  nodes: Partial<ReactorNode>[];
  paging: PagingResult;
}

interface PagedCategoryNodes {
  nodes: Partial<ReactorNodeCategory>[];
  paging: PagingResult;
}

interface ReactorProjectFilterArgs {
  search: string;
  ownerTeam: string;
  owner: string;
  system: string;
  businessUnit: string;
  status: string;
  ids: string[];
  paging: PagingRequest;
}

interface CatalogNodeSyncSuccess {
  __typename?: "CatalogNodeSyncSuccess";
  node: Partial<ReactorNode>;
  message: string;
}

interface CatalogNodeSyncFailure {
  __typename?: "CatalogNodeSyncFailure";
  node: Partial<ReactorNode>;
  errors: string[];
}

interface ReactorCatalogJobAccepted {
  __typename?: "ReactorCatalogJobAccepted";
  jobId: string;
  message?: string;
  node?: Partial<ReactorNode>;
}

type CatalogNodeSyncResult = CatalogNodeSyncSuccess | CatalogNodeSyncFailure | ReactorCatalogJobAccepted;


interface ReactorNodeCatalogIndexSuccess {
  __typename: "ReactorNodeCatalogIndexSuccess"
  nodes: Partial<ReactorNode>[]
  message: string
}

interface ReactorNodeCatalogIndexFailure {
  __typename: "ReactorNodeCatalogIndexFailure"
  errors: string[]
}


type ReactorNodeCatalogIndexResult = ReactorNodeCatalogIndexSuccess | 
  ReactorNodeCatalogIndexFailure

/**
 * Module-level helpers — the @query/@mutation/@property decorators copy
 * UNBOUND function references into the resolver map (see mergeResolver.ts),
 * so `this` inside a decorated method is Apollo's field object, never the
 * class instance. Shared logic must live outside the class.
 */
const graphService = (context: Reactory.Server.IReactoryContext): ISystemGraphManager =>
  context.getService<ISystemGraphManager>("reactor.SystemGraphManager@1.0.0");

function normalizePaging(
  paging?: PagingRequest,
  defaultPageSize: number = 25,
  maxPageSize: number = 500
): { page: number; pageSize: number; skip: number } {
  const page = Math.max(paging?.page || 1, 1);
  const pageSize = Math.min(Math.max(paging?.pageSize || defaultPageSize, 1), maxPageSize);
  return { page, pageSize, skip: (page - 1) * pageSize };
}

/**
 * Resolve a node by its deterministic id. Delegates to the graph façade,
 * which checks the persisted graph, then the lazy tree cache, and returns a
 * minimal placeholder if neither has it (so non-null edge endpoints never
 * crash the query).
 */
const resolveNodeById = async (
  id: number,
  context: Reactory.Server.IReactoryContext
): Promise<Partial<ReactorNode>> => {
  const [node] = await graphService(context).getNodes([id]);
  return node;
};

const relatedNodes = async (
  node: Partial<ReactorNode>,
  context: Reactory.Server.IReactoryContext,
  direction: "dependencies" | "dependents",
  types?: string[]
): Promise<Partial<ReactorNode>[]> => {
  if (!node?.id) return [];
  const graphSvc = graphService(context);
  const edges = await graphSvc.getNodeLinks([node.id], {
    direction: direction === "dependencies" ? "out" : "in",
    types,
  });
  const ids = edges.map((e) =>
    direction === "dependencies" ? e.target : e.source
  );
  const unique = Array.from(new Set(ids));
  return graphSvc.getNodes(unique);
};

/** Notes a change in the project's history. Optional: the change itself is already made. */
const recordChange = async (
  context: Reactory.Server.IReactoryContext,
  project: Partial<IReactorProject>,
  type: string,
  title: string,
  description?: string
): Promise<void> => {
  try {
    await context
      .getService<ReactorProjectRecordService>("reactor.ReactorProjectRecordService@1.0.0")
      ?.recordEvent(project, { type, title, description });
  } catch (error) {
    context.warn(`Could not record "${title}" for project ${project?.name}: ${(error as Error).message}`);
  }
};

/**
 * Access: every Query and Mutation below starts with a gate from
 * services/reactor/access.ts. Reads and the graph edits the GraphExplorer makes
 * need a signed-in member of the calling tenant (`requireMember`); operations
 * that act on every project or on source configuration need an administrative
 * role (`requireAdministrator`). Project reads and project edits are limited to
 * the caller's tenant with `projectScopeFilter`. The __tests__ suite enumerates
 * the resolver map, so an operation added without a gate fails it.
 */
//@ts-ignore
@resolver
class ReactorSystemGraph {
  resolver: any;

  @query("ReactorNodesByNameAndNameSpace")
  async ReactorNodesByNameAndNameSpace(
    _: any,
    args: {
      nameSpace: string;
      name: string;
      term?: string;
      paging: PagingRequest;
    },
    context: Reactory.Server.IReactoryContext
  ): Promise<PagedNodes> {
    requireMember(context, "ReactorNodesByNameAndNameSpace");
    const { name, nameSpace, term } = args;
    const { page, pageSize } = normalizePaging(args.paging, 10, 500);
    const graphSvc = graphService(context);
    const nodes = await graphSvc.searchNodes(term || "", {
      nameSpace,
      name,
      limit: pageSize,
    });

    return {
      nodes: nodes.map(publicNode),
      paging: {
        total: nodes.length,
        hasNext: false,
        page,
        pageSize,
      },
    };
  }

  @query("ReactorNode")
  async ReactorNodeById(
    _: any,
    args: { id: number; key?: string; ancestry?: string },
    context: Reactory.Server.IReactoryContext
  ): Promise<Partial<ReactorNode>> {
    requireMember(context, "ReactorNode");
    const node = await graphService(context).getNode(args.id, args.key || args.ancestry);
    return publicNode(node);
  }

  @property("ReactorNode", "dependencies")
  async getNodeDependencies(
    node: Partial<ReactorNode>,
    _: any,
    context: Reactory.Server.IReactoryContext
  ): Promise<Partial<ReactorNode>[]> {
    const nodes = await relatedNodes(node, context, "dependencies", [
      ReactorLinkType.DEPENDENCY,
    ]);
    return nodes.map(publicNode);
  }

  @property("ReactorNode", "dependents")
  async getNodeDependents(
    node: Partial<ReactorNode>,
    _: any,
    context: Reactory.Server.IReactoryContext
  ): Promise<Partial<ReactorNode>[]> {
    const nodes = await relatedNodes(node, context, "dependents", [
      ReactorLinkType.DEPENDENCY,
    ]);
    return nodes.map(publicNode);
  }

  @property("ReactorNode", "inputs")
  async getNodeInputs(
    node: Partial<ReactorNode>,
    _: any,
    context: Reactory.Server.IReactoryContext
  ): Promise<Partial<ReactorNode>[]> {
    const nodes = await relatedNodes(node, context, "dependents", [ReactorLinkType.INPUT]);
    return nodes.map(publicNode);
  }

  @property("ReactorNode", "outputs")
  async getNodeOutputs(
    node: Partial<ReactorNode>,
    _: any,
    context: Reactory.Server.IReactoryContext
  ): Promise<Partial<ReactorNode>[]> {
    const nodes = await relatedNodes(node, context, "dependencies", [ReactorLinkType.OUTPUT]);
    return nodes.map(publicNode);
  }

  @property("ReactorNode", "parent")
  async getNodeParent(
    node: Partial<ReactorNode>,
    _: any,
    context: Reactory.Server.IReactoryContext
  ): Promise<Partial<ReactorNode> | null> {
    if (node?.parentId === undefined || node?.parentId === null) return null;
    const parent = await resolveNodeById(node.parentId, context);
    return parent ? publicNode(parent) : null;
  }

  @property("ReactorNodeLink", "source")
  async getLinkSource(
    link: ReactorNodeLink,
    _: any,
    context: Reactory.Server.IReactoryContext
  ): Promise<Partial<ReactorNode>> {
    const source = await resolveNodeById(link.source, context);
    return source ? publicNode(source) : null;
  }

  @property("ReactorNodeLink", "target")
  async getLinkTarget(
    link: ReactorNodeLink,
    _: any,
    context: Reactory.Server.IReactoryContext
  ): Promise<Partial<ReactorNode>> {
    const target = await resolveNodeById(link.target, context);
    return target ? publicNode(target) : null;
  }

  @property("ReactorNodeLink", "sourceId")
  getLinkSourceId(link: ReactorNodeLink): number {
    return link.sourceId ?? (link as any).source;
  }

  @property("ReactorNodeLink", "targetId")
  getLinkTargetId(link: ReactorNodeLink): number {
    return link.targetId ?? (link as any).target;
  }

  @property("ReactorNode", "nodeId")
  getNodeId(node: Partial<ReactorNode>): number {
    if (node.nodeId !== undefined && node.nodeId !== null) return node.nodeId;
    if (node.index !== undefined && node.index !== null) return node.index;
    if (typeof node.id === 'number') return node.id;
    const parsed = parseInt(String(node.id), 10);
    return isNaN(parsed) ? 0 : parsed;
  }

  @property("ReactorNode", "index")
  getNodeIndex(node: Partial<ReactorNode>): number {
    if (node.index !== undefined && node.index !== null) return node.index;
    if (node.nodeId !== undefined && node.nodeId !== null) return node.nodeId;
    if (typeof node.id === 'number') return node.id;
    const parsed = parseInt(String(node.id), 10);
    return isNaN(parsed) ? 0 : parsed;
  }

  @property("ReactorNode", "links")
  async getNodeLinks(
    node: Partial<ReactorNode>,
    args: { direction?: "IN" | "OUT" | "BOTH"; types?: string[]; limit?: number },
    context: Reactory.Server.IReactoryContext
  ): Promise<ReactorNodeLink[]> {
    if (!node?.id) return [];
    return graphService(context).getNodeLinks([node.id], {
      direction: (args.direction?.toLowerCase() as "in" | "out" | "both") || "both",
      types: args.types,
      limit: args.limit,
    });
  }

  @query("ReactorNodes")
  async ReactorNodes(
    _: any,
    args: { ids: number[] },
    context: Reactory.Server.IReactoryContext
  ): Promise<Partial<ReactorNode>[]> {
    requireMember(context, "ReactorNodes");
    const ids = (args.ids || []).slice(0, 500);
    const nodes = await graphService(context).getNodes(ids);
    return nodes.map(publicNode);
  }

  @query("ReactorNodeLinks")
  async ReactorNodeLinks(
    _: any,
    args: {
      sources?: number[];
      targets?: number[];
      types?: string[];
      projectId?: string;
      paging?: PagingRequest;
    },
    context: Reactory.Server.IReactoryContext
  ): Promise<{ links: ReactorNodeLink[]; paging: PagingResult }> {
    requireMember(context, "ReactorNodeLinks");
    return graphService(context).findLinks(args);
  }

  @query("ReactorSubgraph")
  async ReactorSubgraph(
    _: any,
    args: {
      rootId: number;
      depth?: number;
      direction?: "IN" | "OUT" | "BOTH";
      nodeTypes?: string[];
      linkTypes?: string[];
      limit?: number;
      includeContainment?: boolean;
      materialize?: boolean;
    },
    context: Reactory.Server.IReactoryContext
  ): Promise<any> {
    requireMember(context, "ReactorSubgraph");
    const partnerId = context.partner?._id?.toString() || (context.user as any)?.partner?._id?.toString();
    const subgraph = await graphService(context).getSubgraph(args.rootId, {
      depth: args.depth,
      direction: (args.direction?.toLowerCase() as "in" | "out" | "both") || "both",
      nodeTypes: args.nodeTypes,
      linkTypes: args.linkTypes,
      limit: args.limit,
      includeContainment: args.includeContainment,
      materialize: args.materialize,
      partnerId,
    });
    return {
      ...subgraph,
      nodes: (subgraph.nodes || []).map(publicNode),
      nodeCount: subgraph.stats?.nodeCount ?? subgraph.nodes.length,
      linkCount: subgraph.stats?.linkCount ?? subgraph.links.length,
      depthReached: subgraph.stats?.depthReached ?? 0,
    };
  }

  @query("ReactorGraphPath")
  async ReactorGraphPath(
    _: any,
    args: { sourceId: number; targetId: number; maxDepth?: number; linkTypes?: string[] },
    context: Reactory.Server.IReactoryContext
  ): Promise<{ found: boolean; nodes: Partial<ReactorNode>[]; links: ReactorNodeLink[] }> {
    requireMember(context, "ReactorGraphPath");
    const graphSvc = graphService(context);
    const path = await graphSvc.findPath(args.sourceId, args.targetId, {
      maxDepth: args.maxDepth,
      linkTypes: args.linkTypes,
    });
    const nodes = path.found ? await graphSvc.getNodes(path.nodeIds) : [];
    return { found: path.found, nodes: nodes.map(publicNode), links: path.links };
  }

  @property("ReactorNode", "children")
  async getChildrenForNode(
    node: Partial<ReactorNode>,
    args: any,
    context: Reactory.Server.IReactoryContext
  ): Promise<Partial<ReactorNode>[]> {
    if (node && node.id) { 
      const children = await graphService(context).getChildren([node] as ReactorNode[]);
      return children.map(publicNode);
    } else {
      context.warn("No node id provided for getChildrenForNode");
    }
    
    return [];
  }

  @query("ReactorNodeCategories")
  async ReactorNodeCategories(
    _: any,
    args: any,
    context: Reactory.Server.IReactoryContext
  ): Promise<Partial<ReactorNodeCategory>[]> {
    requireMember(context, "ReactorNodeCategories");
    return graphService(context).getCategoryNodes();
  }

  @property("ReactorProject", "id")
  getProjectId(project: IReactorProject) {
    return project._id.toString();
  }

  @property("ReactorProject", "fqn")
  getProjectFQN(project: IReactorProject) {
    return `${project.nameSpace}.${project.name}@${project.version || "1.0.0"}`;
  }

  @property("ReactorProject", "graphNodeId")
  async getProjectGraphNodeId(
    project: IReactorProject,
    _args: any,
    context: Reactory.Server.IReactoryContext
  ): Promise<number | null> {
    try {
      const node = await graphService(context).getProjectNode(project);
      return node && node.index !== undefined && node.index !== null ? node.index : null;
    } catch (err) {
      context.warn(`ReactorProject.graphNodeId: ${(err as Error).message}`);
      return null;
    }
  }

  @property("ReactorProject", "repoUrl")
  getProjectRepoUrl(project: IReactorProject, args: any, context: Reactory.Server.IReactoryContext): Promise<string | null> {
    return context
      .getService<ReactorProjectService>("reactor.ReactorProjectService@1.0.0")
      .resolveRepoUrl(project);
  }

  @property("ReactorProject", "tasksUrl")
  getProjectTasksUrl(project: IReactorProject): string | null {
    return project.tasksUrl || process.env.DEFAULT_TASKS_URL || null;
  }

  @property("ReactorProject", "primaryDocumentation")
  async getProjectPrimaryDocument(project: Partial<IReactorProject>, args: any, context: Reactory.Server.IReactoryContext): Promise<ReactorProjectDocumentation> {    
    // we check if the project has a repoPath if it does, we search the folder for the first readme.md 
    if (project.repoPath) {
      const projectSvc = context.getService<ReactorProjectService>(
        "reactor.ReactorProjectService@1.0.0"
      );
      return projectSvc.getPrimaryDocumentation(project);
    } else {
      return {
        id: 0,
        title: "No Documentation",
        content: "This project does not have any documentation available.",
        format: "text",
        created: new Date(),
        createdBy: context.user
      };
    }
  }

  @property("ReactorProject", "additionalDocumentation")
  async getProjectAdditionalDocuments(
    project: Partial<IReactorProject>,
    args: any,
    context: Reactory.Server.IReactoryContext
  ): Promise<ReactorProjectDocumentation[]> {
    // we check if the project has a repoPath if it does, we search the folder for the first readme.md 
    if (project.repoPath) {
      const projectSvc = context.getService<ReactorProjectService>(
        "reactor.ReactorProjectService@1.0.0"
      );
      return projectSvc.getAdditionalDocumentation(project);
    } else {
      return [];
    }
  }

  @property("ReactorProject", "projectMetrics")
  async getProjectMetrics(
    project: Partial<IReactorProject>,
    args: { startDate?: Date; endDate?: Date; interval?: "WINDOW" | "DAY" },
    context: Reactory.Server.IReactoryContext
  ): Promise<IReactorProjectMetrics[]> {
    const projectSvc = context.getService<ReactorProjectService>(
      "reactor.ReactorProjectService@1.0.0"
    );
    return projectSvc.getProjectMetrics(project, args.startDate, args.endDate, args.interval);
  }

  @query("ReactorCatalogNodes")
  async ReactorCatalogNodes(
    _: any,
    args: { paging?: PagingRequest },
    context: Reactory.Server.IReactoryContext
  ): Promise<PagedNodes> {
    requireMember(context, "ReactorCatalogNodes");
    const { page, pageSize } = normalizePaging(args?.paging, 100, 500);
    const graphSvc = graphService(context);
    const nodes = await graphSvc.getCatalogNodes({ page, pageSize });
    return {
      paging: {
        total: nodes.length,
        hasNext: false,
        page,
        pageSize,
      },
      nodes: nodes.map(publicNode),
    };
  }

  @query("ReactorProjects")
  async ReactorProjects(
    _: any,
    args: { filter: ReactorProjectFilterArgs },
    context: Reactory.Server.IReactoryContext
  ): Promise<PageReactorProjectResult> {
    requireMember(context, "ReactorProjects");
    const projectSvc = context.getService<ReactorProjectService>(
      "reactor.ReactorProjectService@1.0.0"
    );
    return projectSvc.getProjects(args.filter, projectScopeFilter(context));
  }

  /**
   * Metrics for the projects named by id, team or business unit, limited to
   * the projects the caller may see. One row per project, with its projectId.
   */
  @query("ReactorProjectMetrics")
  async ReactorProjectMetrics(
    _: any,
    args: { projectMetricsQuery?: ReactorProjectMetricsQuery },
    context: Reactory.Server.IReactoryContext
  ): Promise<IReactorProjectMetrics[]> {
    requireMember(context, "ReactorProjectMetrics");
    const projectSvc = context.getService<ReactorProjectService>(
      "reactor.ReactorProjectService@1.0.0"
    );
    return projectSvc.getMetricsForProjects(args?.projectMetricsQuery ?? {}, projectScopeFilter(context));
  }

  @property("ReactorProjectPathSpec", "id")
  getProjectPathSpecId({ id, path, filter, type }: IReactorProjectPathSpec) {
    if (id && typeof id === 'object' && id.constructor?.name === 'ObjectId') return id;
    if (id) return new ObjectId(id);

    return OBJID.deterministicObjectId(
      `${path || "\\"}-${filter || "*"}-${type || "file"}`
    );
  }

  @property("ReactorProjectPathSpec", "filter")
  getProjectPathSpecFilter({ filter }: IReactorProjectPathSpec) {
    return filter || "*";
  }

  @property("ReactorProjectPathSpec", "type")
  getProjectPathSpecType({ type }: IReactorProjectPathSpec) {
    return type || "file";
  }

  @property("ReactorNode", "attributes")
  getNodeAttributes(
    node: ReactorNode,
    _: any,
    context: Reactory.Server.IReactoryContext
  ): Promise<ReactorNodeAttributes[]> {
    if (node.providerId) {
      const provider = context.getService<AttributeProvider>(node.providerId);
      if (provider) {
        return provider.getAttributes(node);
      }
    } else {
      return Promise.resolve([]);
    }
  }

  @property("ReactorProject", "files")
  getProjectFileSpecs(project: IReactorProject, _: any, context: Reactory.Server.IReactoryContext) { 
    if(project.providerId) {
      const provider = context.getService<IProjectProcessor>(project.providerId);
      if(provider && provider.getFileSpecs) {
        return provider.getFileSpecs(project);
      }
    }
    return [];
  }

  @property("ReactorProject", "projectStatus")
  getProjectStatus(
    project: IReactorProject,
    _: any,
    context: Reactory.Server.IReactoryContext
  ): ReactorProjectStatus {
   
   return project?.projectStatus || ReactorProjectStatus.ACTIVE;
  }



  @mutation("ReactorSyncCatalogNodes")
  async syncCatalogNodes(
    _: any,
    args: { request: { ids: number[] }; async?: boolean },
    context: Reactory.Server.IReactoryContext
  ): Promise<CatalogNodeSyncResult[]> {
    requireAdministrator(context, "ReactorSyncCatalogNodes");
    const isAsync = args?.async !== false;
    const graphSvc = graphService(context);
    const ids = args?.request?.ids || [];
    const results: CatalogNodeSyncResult[] = [];
    for (const id of ids) {
      try {
        const project = await graphSvc.getProjectForCatalogNode({ id });
        if (!project) {
          let node: Partial<ReactorNode> = { id } as Partial<ReactorNode>;
          try {
            node = await graphSvc.getCatalogNode(id);
          } catch {
            /* node may not resolve if project missing */
          }
          results.push({
            __typename: "CatalogNodeSyncFailure",
            node,
            errors: [`Project for catalog node ${id} not found`],
          });
          continue;
        }

        if (isAsync) {
          const job = await graphSvc.enqueueCatalog(project._id?.toString() || project.id);
          let node: Partial<ReactorNode> = { id } as Partial<ReactorNode>;
          try {
            node = await graphSvc.getCatalogNode(id);
          } catch {
            /* fallback */
          }
          results.push({
            __typename: "ReactorCatalogJobAccepted",
            jobId: job.jobId,
            message: job.message || "Catalog job enqueued",
            node,
          });
        } else {
          await graphSvc.catalogProject(project);
          results.push({
            __typename: "CatalogNodeSyncSuccess",
            node: await graphSvc.getCatalogNode(id),
            message: "Catalog node sync complete",
          });
        }
      } catch (e) {
        let node: Partial<ReactorNode> = { id } as Partial<ReactorNode>;
        try {
          node = await graphSvc.getCatalogNode(id);
        } catch {
          /* node may not resolve if project missing */
        }
        results.push({
          __typename: "CatalogNodeSyncFailure",
          node,
          errors: [(e as Error).message],
        });
      }
    }
    return results;
  }

  @mutation("ReactorIndexNodes")
  async indexNodes(
    _: any,
    args: { filter: ReactorProjectFilterArgs; async?: boolean },
    context: Reactory.Server.IReactoryContext
  ): Promise<PagedNodes> {
    requireAdministrator(context, "ReactorIndexNodes");
    const isAsync = args?.async !== false;
    const graphSvc = graphService(context);
    const projectSvc = context.getService<ReactorProjectService>(
      "reactor.ReactorProjectService@1.0.0"
    );

    const { projects } = await projectSvc.getProjects(args.filter, projectScopeFilter(context));
    for (const project of projects) {
      try {
        if (isAsync) {
          await graphSvc.enqueueCatalog(project.id || (project as any)._id?.toString());
        } else {
          await projectSvc.index(project as IReactorProject);
        }
      } catch (e) {
        context.error(
          `Failed to index project ${project.name}: ${(e as Error).message}`
        );
      }
    }

    const nodes = await graphSvc.getCatalogNodes();
    return {
      nodes,
      paging: {
        total: nodes.length,
        hasNext: false,
        page: 1,
        pageSize: nodes.length,
      },
    };
  }

  @query("ReactorNodeCategory")
  async ReactorNodeCategory(
    _: any,
    args: { id: number },
    context: Reactory.Server.IReactoryContext
  ): Promise<Partial<ReactorNodeCategory> | undefined> {
    requireMember(context, "ReactorNodeCategory");
    const categories = await graphService(context).getCategoryNodes();
    return categories.find((cat) => cat.id === args.id);
  }

  @query("ReactorCatalogJobStatus")
  async ReactorCatalogJobStatus(
    _: any,
    args: { jobId: string },
    context: Reactory.Server.IReactoryContext
  ): Promise<any> {
    requireMember(context, "ReactorCatalogJobStatus");
    return graphService(context).getCatalogJobStatus(args.jobId);
  }

  @query("ReactorNodeByCategory")
  async ReactorNodeByCategory(
    _: any,
    args: { ids: number[] },
    context: Reactory.Server.IReactoryContext
  ): Promise<Partial<ReactorNode>[]> {
    requireMember(context, "ReactorNodeByCategory");
    const nodes = await graphService(context).findNodesByCategory(args.ids);
    return nodes.map(publicNode);
  }

  @query("ReactorNodesForType")
  async ReactorNodesForType(
    _: any,
    args: { type: string[] },
    context: Reactory.Server.IReactoryContext
  ): Promise<Partial<ReactorNode>[]> {
    requireMember(context, "ReactorNodesForType");
    const nodes = await graphService(context).findNodesByType(args.type, 1000);
    return nodes.map(publicNode);
  }

  /**
   * Resolve the graph node for a conversation by its deterministic id.
   *
   * `ProcessConversationStep` upserts the node as
   * `nodeId("conversation::<conversationId>")`, and `id` is indexed and unique,
   * so this is one index hit. The conversation id appears nowhere in the node's
   * `name` or `description` (they hold "Conversation: <title>"), which is why
   * searching for it via `ReactorNodesByTerm` can never match — and why doing
   * so costs a full collection scan plus a catalog load every time.
   */
  @query("ReactorConversationNode")
  async ReactorConversationNode(
    _: any,
    args: { conversationId: string },
    context: Reactory.Server.IReactoryContext
  ): Promise<Partial<ReactorNode> | null> {
    requireMember(context, "ReactorConversationNode");
    if (!args.conversationId) return null;
    const id = nodeId(`conversation::${args.conversationId}`);
    const [node] = await graphService(context).getNodes([id]);
    if (node && node.description !== "Unresolved node") return publicNode(node);
    return null;
  }

  @query("ReactorNodesByTerm")
  async ReactorNodesByTerm(
    _: any,
    args: { term: string },
    context: Reactory.Server.IReactoryContext
  ): Promise<Partial<ReactorNode>[]> {
    requireMember(context, "ReactorNodesByTerm");
    const term = (args.term || "").trim();
    if (term === "") return [];

    // `name` and `description` carry no index, so this regex is a collection
    // scan no matter what. Keep the result cap modest and refuse the shapes
    // that can only ever scan for nothing: a bare id is a caller using the
    // wrong query (see ReactorConversationNode).
    const looksLikeObjectId = /^[0-9a-f]{24}$/i.test(term);
    if (looksLikeObjectId) {
      context.warn(
        `[ReactorSystemGraph] ReactorNodesByTerm called with what looks like an ObjectId ("${term}"). ` +
        `Node names and descriptions never contain raw ids — use ReactorConversationNode or ReactorNode(id:) instead.`
      );
      return [];
    }

    const nodes = await graphService(context).searchNodes(term, { limit: 100 });
    return nodes.map(publicNode);
  }

  @query("ReactorProject")
  async ReactorProject(
    _: any,
    args: { id: string },
    context: Reactory.Server.IReactoryContext
  ): Promise<Partial<IReactorProject> | undefined> {
    requireMember(context, "ReactorProject");
    const projectService = context.getService<ReactorProjectService>(
      "reactor.ReactorProjectService@1.0.0"
    );
    // getProject resolves by ObjectId string, FQN, name or repo path.
    // Out of the caller's tenant resolves to null, the same as "no such project".
    return projectService.getProject(args.id, projectScopeFilter(context));
  }

  @mutation("ReactorCreateNodeLink")
  async ReactorCreateNodeLink(
    _: any,
    args: { input: { from: number; to: number; types?: string[]; title?: string; description?: string } },
    context: Reactory.Server.IReactoryContext
  ): Promise<any> {
    requireMember(context, "ReactorCreateNodeLink");
    const graphSvc = graphService(context);
    try {
      const { from, to, types, title, description } = args.input;
      const primaryType = (types && types[0]) || ReactorLinkType.DIRECT;
      const link = await graphSvc.createLink(
        { id: from } as ReactorNode,
        primaryType,
        { id: to } as ReactorNode
      );
      // Apply the full type set / labels supplied by the caller.
      const updated = await graphSvc.updateLink({
        ...link,
        types: (types as ReactorLinkType[]) || link.types,
        title: title ?? link.title,
        description: description ?? link.description,
      });
      return {
        __typename: "ReactorCreateNodeLinkSuccess",
        link: updated,
        message: "Link created",
      };
    } catch (e) {
      return {
        __typename: "ReactorCreateNodeLinkFailure",
        link: { id: 0, source: args.input.from, target: args.input.to },
        error: (e as Error).message,
      };
    }
  }

  @mutation("ReactorUpdateNodeLink")
  async ReactorUpdateNodeLink(
    _: any,
    args: { input: { from: number; to: number; types?: string[]; title?: string; description?: string } },
    context: Reactory.Server.IReactoryContext
  ): Promise<any> {
    requireMember(context, "ReactorUpdateNodeLink");
    const graphSvc = graphService(context);
    try {
      const { from, to, types, title, description } = args.input;
      const primaryType = (types && types[0]) || ReactorLinkType.DIRECT;
      // Ensure the edge exists, then apply the incoming fields.
      const link = await graphSvc.createLink(
        { id: from } as ReactorNode,
        primaryType,
        { id: to } as ReactorNode
      );
      const updated = await graphSvc.updateLink({
        ...link,
        types: (types as ReactorLinkType[]) || link.types,
        title: title ?? link.title,
        description: description ?? link.description,
      });
      return {
        __typename: "ReactorNodeLinkUpdateSuccess",
        link: updated,
        message: "Link updated",
      };
    } catch (e) {
      return {
        __typename: "ReactorNodeLinkUpdateFailure",
        link: { id: 0, source: args.input.from, target: args.input.to },
        error: (e as Error).message,
      };
    }
  }

  @mutation("ReactorDeleteNodeLink")
  async ReactorDeleteNodeLink(
    _: any,
    args: { id: number },
    context: Reactory.Server.IReactoryContext
  ): Promise<any> {
    requireMember(context, "ReactorDeleteNodeLink");
    const graphSvc = graphService(context);
    try {
      await graphSvc.deleteLink({ id: args.id } as ReactorNodeLink);
      return { __typename: "ReactorDeleteNodeLinkSuccess", id: args.id, message: "Link deleted" };
    } catch (e) {
      return { __typename: "ReactorDeleteNodeLinkFailure", id: args.id, error: (e as Error).message };
    }
  }

  @mutation("ReactorSaveSystemGraph")
  async ReactorSaveSystemGraph(
    _: any,
    args: { graph: { title?: string; share?: boolean; nodes?: number[]; links?: { id: number; types?: string[]; title?: string; description?: string }[] } },
    context: Reactory.Server.IReactoryContext
  ): Promise<any> {
    requireMember(context, "ReactorSaveSystemGraph");
    const graphSvc = graphService(context);
    try {
      const links = args.graph?.links || [];
      for (const l of links) {
        await graphSvc.updateLink({
          id: l.id,
          types: l.types as ReactorLinkType[],
          title: l.title,
          description: l.description,
        } as ReactorNodeLink);
      }
      return {
        __typename: "ReactorSystemGraphSaveSuccess",
        success: true,
        message: `Saved graph with ${links.length} link update(s)`,
      };
    } catch (e) {
      return {
        __typename: "ReactorSysteGraphSaveFailure",
        id: 0,
        error: (e as Error).message,
      };
    }
  }

  @query("ReactorProjectByName")
  async ReactorProjectByName(
    _: any,
    args: { name: string; nameSpace?: string },
    context: Reactory.Server.IReactoryContext
  ): Promise<Partial<IReactorProject> | undefined> {
    requireMember(context, "ReactorProjectByName");
    const projectSvc = context.getService<ReactorProjectService>(
      "reactor.ReactorProjectService@1.0.0"
    );
    const pagedProjects = await projectSvc.getProjects({
      comparitor: {
        name: args.name
      }
    }, projectScopeFilter(context));

    if (pagedProjects.paging.total >= 1) {
      return pagedProjects.projects[0];
    }
  }

  @mutation("ReactorUpdateProject")
  async ReactorUpdateProject(
    _: any,
    args: { projectId: string; updates: any },
    context: Reactory.Server.IReactoryContext
  ): Promise<any> {
    requireMember(context, "ReactorUpdateProject");
    try {
    const projectSvc = context.getService<ReactorProjectService>(
      "reactor.ReactorProjectService@1.0.0"
    );
    const visible = await projectSvc.getProject(args.projectId, projectScopeFilter(context));
    if (!visible) {
      return {
        __typename: "ReactorProjectUpdateFailure",
        id: args.projectId,
        error: "Project not found"
      };
    }
    const updated = await projectSvc.updateProject(String(visible._id || args.projectId), args.updates);
    if(updated) {
      await recordChange(context, updated, "INFO", "Project details updated", `Changed: ${Object.keys(args.updates ?? {}).join(", ")}`);
      // The update returns ids where the response selects documents.
      const result = (await projectSvc.getProject(String(updated._id), projectScopeFilter(context))) ?? updated;
      return {
        __typename: "ReactorProjectUpdateSuccess",
        id: result._id.toString(),
        project: result,
        message: "Project updated successfully"
      };
    } else {
      return {
        __typename: "ReactorProjectUpdateFailure",
          id: args.projectId,
          error: "Failed to update project"
        };
      }
    } catch (error) {
      context.error("Error updating project", { error, projectId: args.projectId });
      return {
        __typename: "ReactorProjectUpdateFailure",
        error: error.message || "An error occurred while updating project",
        id: args.projectId
      };
    }
  }

  @mutation("ReactorUpdateProjectDocumentation")
  async ReactorUpdateProjectDocumentation(
    _: any,
    args: { projectId: string; additionalDocumentation: any[] },
    context: Reactory.Server.IReactoryContext
  ): Promise<any> {
    requireMember(context, "ReactorUpdateProjectDocumentation");
    try {
      const projectSvc = context.getService<ReactorProjectService>(
        "reactor.ReactorProjectService@1.0.0"
      );
      
      // Get the current project, if the caller's tenant can see it
      const project = await projectSvc.getProject(args.projectId, projectScopeFilter(context));
      if (!project) {
        return {
          __typename: "ReactorProjectDocumentationUpdateFailure",
          error: "Project not found"
        };
      }

      // Update the project with new additional documentation
      // Documents with a path are read from the repository each time; storing a
      // copy would show them twice and let the copy go stale.
      const documents = (args.additionalDocumentation ?? []).filter((doc) => !doc?.path);
      const updatedProject = await projectSvc.updateProject(String(project._id || args.projectId), {
        secondaryDocumentation: documents.map((doc) => ({
          ...doc,
          createdBy: doc.createdBy || context.user?._id,
          updated: new Date(),
        })),
      });

      if (updatedProject) {
        await recordChange(context, updatedProject, "DOCUMENTATION", "Project documentation updated");
        return {
          __typename: "ReactorProjectDocumentationUpdateSuccess",
          project: updatedProject,
          message: "Project documentation updated successfully"
        };
      } else {
        return {
          __typename: "ReactorProjectDocumentationUpdateFailure",
          error: "Failed to update project documentation"
        };
      }
    } catch (error) {
      context.error("Error updating project documentation", { error, projectId: args.projectId });
      return {
        __typename: "ReactorProjectDocumentationUpdateFailure",
        error: error.message || "An error occurred while updating project documentation"
      };
    }
  }

  @mutation("ReactorUpdateNode")
  async ReactorUpdateNode(
    _: any,
    args: { id: number; data: any },
    context: Reactory.Server.IReactoryContext
  ): Promise<Partial<ReactorNode>> {
    requireMember(context, "ReactorUpdateNode");
    const { id, data } = args;
    const node = await graphService(context).updateNode(id, { data });
    return publicNode(node);
  }

  @mutation("ReactorLinkCrossProjectDeps")
  async ReactorLinkCrossProjectDeps(
    _: any,
    args: { projectId?: string },
    context: Reactory.Server.IReactoryContext
  ): Promise<{ createdLinks: number; totalExternals: number; message: string }> {
    requireAdministrator(context, "ReactorLinkCrossProjectDeps");
    const graphSvc = graphService(context);
    const result = await graphSvc.linkExternalProjects(args.projectId);
    return {
      ...result,
      message: `Created ${result.createdLinks} cross-project link(s) across ${result.totalExternals} external dependency node(s)`,
    };
  }

  @query("ReactorExternalSources")
  async ReactorExternalSources(
    _: any,
    __: any,
    context: Reactory.Server.IReactoryContext
  ): Promise<any[]> {
    requireAdministrator(context, "ReactorExternalSources");
    const projectSvc = context.getService<any>("reactor.ReactorProjectService@1.0.0");
    const sources = (await projectSvc?.listExternalSources?.(projectScopeFilter(context))) || [];
    return sources.map((p: any) => externalSourceShape(p));
  }

  @mutation("ReactorRegisterExternalSource")
  async ReactorRegisterExternalSource(
    _: any,
    args: {
      input: {
        nameSpace: string;
        name: string;
        version?: string;
        scheme: string;
        sourceKey: string;
        settingKey?: string;
        options?: any;
        syncSchedule?: string;
        sync?: boolean;
      };
    },
    context: Reactory.Server.IReactoryContext
  ): Promise<{ source: any; jobId?: string; message: string }> {
    requireAdministrator(context, "ReactorRegisterExternalSource");
    const projectSvc = context.getService<any>("reactor.ReactorProjectService@1.0.0");
    if (!projectSvc?.registerExternalSource) {
      throw new Error("ReactorProjectService does not support external source registration");
    }
    const { sync = true, ...input } = args.input;
    // Registering an FQN that already exists updates that record: refuse when
    // it belongs to another tenant, and stamp new records with the caller's.
    const version = input.version || "1.0.0";
    const fqn = `${input.nameSpace}.${input.name}@${version}`;
    const scope = projectScopeFilter(context);
    if (scope && projectSvc.getProject) {
      const existing = await projectSvc.getProject(fqn);
      if (existing && !(await projectSvc.getProject(fqn, scope))) {
        throw new Error(`External source ${fqn} is registered by another application.`);
      }
    }
    const project = await projectSvc.registerExternalSource({
      ...input,
      client: tenantClientId(context) || undefined,
    });
    let jobId: string | undefined;
    if (sync) {
      try {
        const res = await projectSvc.enqueueCatalog(String(project._id || project.id), {});
        jobId = res?.jobId;
      } catch (err) {
        context.warn(
          `ReactorRegisterExternalSource: initial sync enqueue failed: ${(err as Error).message}`
        );
      }
    }
    return {
      source: externalSourceShape(project),
      jobId,
      message: `Registered ${input.scheme} source ${project.fqn}${jobId ? `; sync job ${jobId} enqueued` : ""}`,
    };
  }

  @mutation("ReactorRemoveExternalSource")
  async ReactorRemoveExternalSource(
    _: any,
    args: { idOrFqn: string; purgeGraph?: boolean },
    context: Reactory.Server.IReactoryContext
  ): Promise<{ archived: boolean; nodesDeleted: number; edgesDeleted: number; message: string }> {
    requireAdministrator(context, "ReactorRemoveExternalSource");
    const projectSvc = context.getService<any>("reactor.ReactorProjectService@1.0.0");
    const scope = projectScopeFilter(context);
    if (scope && !(await projectSvc.getProject(args.idOrFqn, scope))) {
      throw new Error(`External source not found: ${args.idOrFqn}`);
    }
    const result = await projectSvc.removeExternalSource(args.idOrFqn, {
      purgeGraph: args.purgeGraph,
    });
    return {
      ...result,
      message: `Archived ${args.idOrFqn} (${result.nodesDeleted} node(s), ${result.edgesDeleted} edge(s) purged)`,
    };
  }

  @mutation("ReactorSyncExternalSources")
  async ReactorSyncExternalSources(
    _: any,
    __: any,
    context: Reactory.Server.IReactoryContext
  ): Promise<{ enqueued: number; jobs: any[]; message: string }> {
    requireAdministrator(context, "ReactorSyncExternalSources");
    const projectSvc = context.getService<any>("reactor.ReactorProjectService@1.0.0");
    const { enqueued } = await projectSvc.syncDueExternalSources();
    return {
      enqueued: enqueued.length,
      jobs: enqueued,
      message: `Enqueued ${enqueued.length} due external source sync(s)`,
    };
  }

  @mutation("ReactorLinkTicketMentions")
  async ReactorLinkTicketMentions(
    _: any,
    args: { projectId?: string },
    context: Reactory.Server.IReactoryContext
  ): Promise<{
    createdLinks: number;
    resourcesScanned: number;
    projectsLinked: number;
    message: string;
  }> {
    requireAdministrator(context, "ReactorLinkTicketMentions");
    const graphSvc = graphService(context) as any;
    const result = await graphSvc.linkTicketMentions(args.projectId);
    return {
      ...result,
      message: `Created ${result.createdLinks} cross-domain link(s) — ${result.resourcesScanned} resource(s) scanned, ${result.projectsLinked} project tasksUrl link(s)`,
    };
  }
}

/** Projects a ReactorProject with a source spec into the GraphQL shape. */
const externalSourceShape = (p: any) => ({
  id: String(p?._id || p?.id || ""),
  fqn: p?.fqn,
  name: p?.name,
  nameSpace: p?.nameSpace,
  version: p?.version,
  scheme: p?.source?.scheme,
  sourceKey: p?.source?.sourceKey,
  settingKey: p?.source?.settingKey,
  options: p?.source?.options,
  syncSchedule: p?.source?.syncSchedule,
  lastSync: p?.lastSync,
  indexingJobId: p?.indexingJobId,
  projectStatus: p?.projectStatus !== undefined ? String(p.projectStatus) : undefined,
  graphRootId: p?.graphRootId,
});

export default ReactorSystemGraph;
