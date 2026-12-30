import { ObjectId } from 'mongodb';

export enum ReactorNodeType { 
  INPUT = 'INPUT',
  OUTPUT = 'OUTPUT',
  PROCESS = 'PROCESS',
  SYSTEM = 'SYSTEM',
  DATASTORE = 'DATASTORE',
  CHILD = 'CHILD',  
  CONNECTION = 'CONNECTION',
  DEPENDENCY = 'DEPENDENCY',
  CONTAINER = 'CONTAINER',
  CLOUD = 'CLOUD',
  CONSUMER = 'CONSUMER',
  CONFIG = 'CONFIG',
  FOLDER = 'FOLDER',
  FILE = 'FILE',
  FUNCTION = 'FUNCTION',
  ENDPOINT = 'ENDPOINT',
  /**
   * A prose document (markdown, reStructuredText, AsciiDoc, plain text). Used
   * instead of FILE for files the document analyzers can outline, so the
   * explorer can present documentation differently from source.
   */
  DOCUMENT = 'DOCUMENT',
  /** A heading-delimited section inside a DOCUMENT. Nests by heading level. */
  SECTION = 'SECTION',
  /**
   * A subject a document is about - a frontmatter tag, keyword or glossary
   * term. Project-scoped and shared, so documents that discuss the same topic
   * become connected.
   */
  TOPIC = 'TOPIC',
  /**
   * An out-of-repo resource a document points at: an external URL, an image
   * host, a ticket, a mailto address.
   */
  RESOURCE = 'RESOURCE',
  /**
   * A work item from an external tracker (Jira issue, story, bug, epic).
   * `data.issueType` disambiguates the concrete kind.
   */
  TICKET = 'TICKET',
  /** An agile board (scrum / kanban) from an external tracker. */
  BOARD = 'BOARD',
  /** A sprint / iteration on a BOARD. */
  SPRINT = 'SPRINT',
  /**
   * A person referenced by external entities (an assignee, an owner).
   * Source-scoped and shared, like TOPIC - two tickets assigned to the same
   * person attach to one node. Carries display identity only, never emails.
   */
  PERSON = 'PERSON',
  /** A database schema / namespace inside a DATASTORE. */
  SCHEMA = 'SCHEMA',
  /** A database table. */
  TABLE = 'TABLE',
  /** A database view. */
  VIEW = 'VIEW',
  /** A database column inside a TABLE or VIEW. */
  COLUMN = 'COLUMN',
  /** A stored procedure / function / routine inside a SCHEMA. */
  PROCEDURE = 'PROCEDURE',
}


export interface ReactorNodeCategory {
  id: string | ObjectId
  name: string
  description: string
  children: ReactorNodeCategory[]
  nodes?: ReactorNode[]
}

export interface ReactorNodeMetricType {
  id: string | ObjectId
  name: string
  description?: string
  units: string
}

export interface ReactorNodeMetric {
  id: string | ObjectId
  type: ReactorNodeMetricType
  value: string
}

/**
 * The kinds of relationship an edge can express. Mirrors the ReactorLinkType
 * enum in the GraphQL schema. An edge may carry more than one type (e.g. a file
 * that both imports and depends on another).
 */
export enum ReactorLinkType {
  INPUT = 'INPUT',
  OUTPUT = 'OUTPUT',
  DEPENDENCY = 'DEPENDENCY',
  CONNECTION = 'CONNECTION',
  INFERRED = 'INFERRED',
  DIRECT = 'DIRECT',
  /** A calls B (function/method invocation). */
  CALL = 'CALL',
  /** A extends B (class inheritance). */
  INHERITS = 'INHERITS',
  /** A implements B (interface implementation). */
  IMPLEMENTS = 'IMPLEMENTS',
  /** A references B (generic symbol reference). */
  REFERENCE = 'REFERENCE',
  /** A is a symlink resolving to B (filesystem symbolic link). */
  SYMLINK = 'SYMLINK',
  /**
   * A documents B - a document (or one of its sections) describes a code file,
   * folder or symbol. The inverse of "is documented by".
   */
  DOCUMENTS = 'DOCUMENTS',
  /** A mentions B - a document references a topic, term or entity. */
  MENTIONS = 'MENTIONS',
  /** A embeds B - an image, diagram or transcluded document inside A. */
  EMBEDS = 'EMBEDS',
  /**
   * A contains B (parent → child containment). Synthesized in subgraph
   * responses from `parentId` — never persisted to reactor_node_links.
   */
  CONTAINS = 'CONTAINS',
  /** A blocks B (an external tracker "Blocks" issue link). */
  BLOCKS = 'BLOCKS',
  /** A duplicates B (an external tracker "Duplicate"/"Cloners" issue link). */
  DUPLICATES = 'DUPLICATES',
  /**
   * A relates to B - the catch-all for external tracker issue links whose type
   * has no dedicated member; `title` carries the raw link-type name.
   */
  RELATES = 'RELATES',
  /**
   * A is a member of B (ticket → sprint / epic / board). Distinct from
   * CONTAINS, which stays synthesized-from-parentId only (invariant I8).
   */
  PART_OF = 'PART_OF',
  /** A is assigned to B (ticket → PERSON). */
  ASSIGNED_TO = 'ASSIGNED_TO',
  /**
   * A foreign-key relationship: column → referenced column, and table →
   * referenced table. `data.constraintName` carries the constraint.
   */
  FOREIGN_KEY = 'FOREIGN_KEY',
}

export interface ReactorNodeLink {
  /** Deterministic id derived from (source, target, primary type). */
  id: number
  /** Source node id (deterministic node id). */
  source: number
  /** Target node id (deterministic node id). */
  target: number
  /**
   * @deprecated Use `types`. Retained for backwards compatibility - when set it
   * is treated as the primary/first entry of `types`.
   */
  type?: string
  /** The relationship types this edge expresses. */
  types?: (ReactorLinkType | string)[]
  /** Short human label for the edge (e.g. the imported symbol name). */
  title?: string
  description?: string
  /** The project this edge belongs to, used for scoping queries. */
  projectId?: string | number
  /** Optional partner/tenant id owning this edge. */
  partnerId?: string | number
  /** Optional organization id owning this edge. */
  organizationId?: string | number
  /** Run id for the process() invocation that wrote this edge (for project-scoped GC). */
  runId?: string
  /** When this edge was (re)indexed. */
  indexedAt?: Date
  /** Arbitrary edge metadata (line numbers, resolved module, etc.). */
  data?: any
  created?: Date
  updated?: Date
}

export interface ReactorNodeForceLink extends ReactorNodeLink {
  value: number;
}

export interface ReactorNodeAttribute {
  id: number
  key: string
  value: string  
}

export interface ReactorNode extends Reactory.IComponentFqnDefinition {
  id: number
  index: number
  key: string
  type: ReactorNodeType
  categories?: ReactorNodeCategory[]  
  description?: string
  parentId?: number
  source?: string
  locations?: string[]
  providerId?: string
  attributes?: ReactorNodeAttribute[] 
  metrics?: ReactorNodeMetric[]
  children?: ReactorNode[]
  dependencies?: ReactorNode[]  
  inputs?: ReactorNode[]
  outputs?: ReactorNode[]
  links?: Partial<ReactorNodeLink>[]
  created?: Date
  updated?: Date
  /** Project id (stringified) owning this node. */
  projectId?: string | number
  /** Optional partner/tenant id owning this node. */
  partnerId?: string | number
  /** Optional organization id owning this node. */
  organizationId?: string | number
  /** Project FQN (nameSpace.name@version) for scoping. */
  projectFqn?: string
  /** Run id for the process() invocation that wrote this node (for project-scoped GC). */
  runId?: string
  /** When this node was (re)indexed. */
  indexedAt?: Date
  /** Optional content hash for future incremental indexing (session 08). Nullable. */
  contentHash?: string
  data: any
}

export interface ReactorDataNode<T> extends ReactorNode {
  data: T
}

/**
 * Options controlling a bounded traversal of the persisted system graph.
 * All numeric options are clamped server-side to their documented caps.
 */
export interface ReactorSubgraphOptions {
  /** BFS depth from the root node. Default 2, hard cap 5. */
  depth?: number
  /** Optional partner/tenant id filter. */
  partnerId?: string
  /** Which edge directions to follow from the frontier. Default 'both'. */
  direction?: 'in' | 'out' | 'both'
  /** Restrict traversal to edges carrying at least one of these types. */
  linkTypes?: (ReactorLinkType | string)[]
  /** Restrict result nodes to these types (root is always included). */
  nodeTypes?: (ReactorNodeType | string)[]
  /** Maximum number of nodes in the result. Default 500, hard cap 2000. */
  limit?: number
  /** Synthesize CONTAINS edges from parentId relationships. Default true. */
  includeContainment?: boolean
  /**
   * When true, lazily materialize filesystem children for frontier nodes that
   * have no persisted children, up to `materializeBudget` expansions.
   * Default false — persisted-graph only.
   */
  materialize?: boolean
  /** Maximum lazy children expansions when `materialize` is true. Default 200. */
  materializeBudget?: number
}

/**
 * A saved explorer view: everything needed to reproduce a graph view in the
 * 2D or 3D renderer — positions, expanded/hidden sets, filters, layout, view
 * mode and a world-space camera. Supersedes ReactorNodeUI (never wired).
 */
export type ReactorGraphViewMode = 'TWO_D' | 'THREE_D'

export interface ReactorGraphPerspectiveFilters {
  nodeTypes?: string[] | null
  linkTypes?: string[] | null
}

export interface ReactorGraphViewport {
  cameraX?: number
  cameraY?: number
  cameraZ?: number
  targetX?: number
  targetY?: number
  targetZ?: number
  zoom?: number
}

export interface ReactorGraphPerspective {
  id?: string | ObjectId
  name: string
  /** Owning user id — always resolved server-side. */
  owner: string | ObjectId
  projectId?: string
  rootNodeId?: number
  nodePositions: { nodeId: number; x: number; y: number; z?: number }[]
  /** Expanded node ids, stringified (historical name). */
  expandedKeys?: string[]
  hiddenNodeIds?: number[]
  filters?: ReactorGraphPerspectiveFilters | null
  layout?: string
  viewMode?: ReactorGraphViewMode
  depth?: number
  viewport?: ReactorGraphViewport
  share?: boolean
  isDefault?: boolean
  created?: Date
  updated?: Date
}

/** Result of a bounded subgraph traversal. */
export interface ReactorSubgraph {
  rootId: number
  nodes: Partial<ReactorNode>[]
  links: Partial<ReactorNodeLink>[]
  /** True when the traversal stopped because a limit or budget was reached. */
  truncated: boolean
  stats?: {
    nodeCount: number
    linkCount: number
    depthReached: number
  }
}

export interface ReactorNodePosition {
  x: number
  y: number
}

export interface ReactorNodeOption {
  id: number
  key: string
  value: string
}

export interface ReactorNodeUI {
  id: number
  node: ReactorNode | ReactorDataNode<any>
  position: ReactorNodePosition
  options: ReactorNodeOption[]
}

export type ReactorCatalogJobState = 'PENDING' | 'RUNNING' | 'COMPLETE' | 'FAILED';

export interface ReactorCatalogJobStats {
  filesProcessed?: number;
  nodesCreated?: number;
  linksCreated?: number;
  durationMs?: number;
}

export interface ReactorCatalogJobStatus {
  jobId: string;
  status: ReactorCatalogJobState;
  message?: string;
  error?: string;
  stats?: ReactorCatalogJobStats;
  startedAt?: Date;
  completedAt?: Date;
}

/**
 * Generic AI Model definition for provider abstraction.
 */
export interface AIModel {
  id: string;
  name?: string;
  created?: number;
  provider?: string;
  [key: string]: any;
}

/**
 * Generic list response for AI provider abstraction.
 */
export interface AIListResponse<T> {
  data: T[];
  object: string;
  has_more?: boolean;
}

/**
 * Generic fine-tuning job object for provider abstraction.
 */
export interface AIFineTuningJob {
  id: string;
  model: string;
  created_at: number;
  finished_at?: number;
  fine_tuned_model?: string;
  status: string;
  [key: string]: any;
}

/**
 * Generic fine-tuning job creation params.
 */
export interface CreateAIFineTuningJobParams {
  model: string;
  training_file: string;
  validation_file?: string;
  hyperparameters?: Record<string, any>;
  suffix?: string;
}

/**
 * Generic fine-tuning event.
 */
export interface AIFineTuningEvent {
  id: string;
  created_at: number;
  level: string;
  message: string;
  object: string;
}

/**
 * Generic file object for AI provider abstraction.
 */
export interface AIFile {
  id: string;
  object: string;
  bytes: number;
  created_at: number;
  filename: string;
  purpose: string;
  status_details?: string;
  url?: string;
  [key: string]: any;
}

/**
 * Generic image object for AI provider abstraction.
 */
export interface AIImage {
  url?: string;
  b64_json?: string;
  [key: string]: any;
}

/**
 * Generic image generation result.
 */
export interface AIImageGenerationResult {
  created: number;
  data: Partial<AIImage>[];
}

/**
 * Generic image generation params.
 */
export interface AIImageGenerationParams {
  prompt: string;
  n?: number;
  response_format?: string;
  size?: string;
  user?: string;
  [key: string]: any;
}

/**
 * Requested structured-output constraint for a chat turn.
 *
 * The `schema` is a JSON Schema (draft-07 subset) that each provider translates
 * into its native mechanism:
 * - OpenAI:    `response_format: { type: 'json_schema', json_schema: {...} }`
 * - Gemini:    `generationConfig.responseMimeType` + `responseSchema`
 * - Ollama:    top-level `format` set to the schema object
 * - Claude (Anthropic, Bedrock): a forced `tool_choice` on a synthetic schema tool; the
 *   native output format on models that refuse one, where every object must list its properties
 */
export interface ReactorStructuredOutput {
  /** JSON Schema. Object schemas should set additionalProperties:false. */
  schema: Record<string, any>;
  /** Name for the schema/tool. Default "response". */
  name?: string;
  /** Strict schema adherence where the provider supports it. Default true. */
  strict?: boolean;
}

/**
 * Provider-agnostic, normalized configuration for a single chat turn.
 *
 * Callers set the normalized fields; each provider translates the subset it
 * supports into its native SDK payload and ignores the rest (gated by model
 * capability). `raw` is a per-provider escape hatch, shallow-merged LAST into
 * the SDK payload — use sparingly.
 */
export interface ReactorProviderConfig {
  /** Constrain the model's output to a JSON Schema. */
  structuredOutput?: ReactorStructuredOutput;
  /** Reasoning/thinking depth. */
  reasoningEffort?: string;
  thinking?: import('../services/reactor/thinking').ThinkingPreference;
  /** Internal, resolved from the authorized model registry; not accepted over GraphQL. */
  thinkingResolved?: boolean;
  resolvedThinking?: Record<string, any>;
  modelThinking?: import('../ai/providers/provider-loader').ModelThinkingSupport;

  /** Sampling temperature (several providers hardcode this today). */
  temperature?: number;
  /** Nucleus sampling. */
  topP?: number;
  /** Max output tokens for this turn. */
  maxTokens?: number;
  /** Stop sequences. */
  stopSequences?: string[];
  /** Tool selection. Interacts with structuredOutput (see provider notes). */
  toolChoice?: "auto" | "none" | { name: string };
  /** Multimodal output modalities (Gemini / OpenAI image output). */
  responseModalities?: ("text" | "image")[];
  /** Provider-specific escape hatch, shallow-merged into the SDK payload last. */
  raw?: Record<string, any>;
}

/**
 * Generic chat params for AI provider abstraction.
 */
export interface AIChatParams {
  personaId: string;
  message: string;
  chatSessionId?: string;
  role?: "user" | "assistant" | "tool" | "system";
  /** Optional normalized, provider-agnostic augmented config for this turn. */
  providerConfig?: ReactorProviderConfig;
  /**
   * Identity of the turn being sent, when it has ALREADY been persisted to the
   * conversation transcript before the provider was called.
   *
   * The message store is authoritative and `ReactorConversationService.sendMessage`
   * writes the turn before invoking the provider, so the transcript the provider
   * loads ends with it. Providers use this id to drop that duplicate instead of
   * sending the turn twice — see `AIProviderBase.excludeInFlightTurn`.
   *
   * Omitted by callers that do not persist first (e.g. compaction summaries and
   * the audio path), where the current message genuinely is not in the transcript.
   */
  currentTurnMessageId?: string;
  [key: string]: any;
}

/**
 * Generic audio chat params for AI provider abstraction.
 */
export interface AIAudioChatParams extends AIChatParams {
  audio: string | Buffer[];
  format: string;
  [key: string]: any;
}

/**
 * Generic chat choice object for AI provider abstraction.
 */
export interface AIChatChoice { 
  index: number;
  message: {
    role: string;
    content: string;
    tool_calls?: {
      id: string;
      type: string;
      function: {
        name: string;
        arguments: string;
      };
    }[];
  };
  finish_reason: string;
  [key: string]: any;
}

/**
 * Token usage reported by the AI provider for a single API call.
 * promptTokens includes the full conversation context sent to the model.
 * completionTokens is the new tokens generated by the model.
 * totalTokens = promptTokens + completionTokens.
 */
export interface AIChatCompletionUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /**
   * Prompt tokens the provider served from its prompt cache.
   *
   * Anthropic: `cache_read_input_tokens`. Google: `cachedContentTokenCount`.
   * Absent when the provider reports no cache split, which prices every prompt
   * token at the full input rate — the honest upper bound, never an invented
   * discount.
   */
  cacheHitTokens?: number | null;
  /**
   * Prompt tokens that were not read from the cache, so that hits and misses
   * add up to `promptTokens`. Includes the tokens written to the cache.
   */
  cacheMissTokens?: number | null;
  /**
   * The part of `cacheMissTokens` that was written to the cache, which costs
   * more than plain input.
   *
   * Anthropic: `cache_creation_input_tokens`. Bedrock: `cacheWriteInputTokens`.
   * OpenAI: `prompt_tokens_details.cache_write_tokens`.
   */
  cacheWriteTokens?: number | null;
  /** The part of `cacheWriteTokens` with a one-hour lifetime, which costs more again. */
  cacheLongWriteTokens?: number | null;
  /**
   * The size of the conversation as the model last saw it: the prompt plus the
   * completion of the LAST model request in this turn.
   *
   * Equal to `totalTokens` for a single request. A provider that runs its own
   * tool loop makes several requests per turn and sums their usage, which is
   * right for cost and the usage ledger but is not a context size (a long loop
   * re-sends the growing history each round). Such a provider sets this field,
   * and the conversation's `tokenCount` is taken from it rather than from
   * `totalTokens`.
   */
  contextTokens?: number | null;
}

/**
 * Generic chat completion result for AI provider abstraction.
 */
export interface AIChatCompletion {
  id: ObjectId | string;
  object: string;
  created: Date;
  choices: AIChatChoice[];
  images?: AIImage[];
  usage?: AIChatCompletionUsage;
  [key: string]: any;
}

export interface McpSession {
  id: string | ObjectId;
  serverName: string;
  description?: string;
  serviceCommand?: string;
  headers?: Record<string, string>;
  url?: string;
  token?: string;
  tools?: any[]; 
  status: 'active' | 'inactive' | 'terminated' | 'error' | 'pending';
  created: Date;
  updated: Date;
  expires?: Date;
}

export interface BackStageCatalogInfo {
  apiVersion: string;
  kind: string;
  metadata: {
    name: string;
    annotations?: Record<string, string>;
    title?: string;
    description?: string;
    links?: Array<{
      title: string;
      url: string;
    }>;
    tags?: string[];
  };
  spec: {
    owner: string;
    system?: string;
    type?: string;
    lifecycle?: string;
    [key: string]: any;
  };
}

export interface Manifest {
  metadata: {
    type: string;
    project: string;
    description: string;
    category: string;
    tier: string;
    data_classification: string;
    last_updated: string;
    owner: {
      team: string;
      slack: string;
      email: string;
    };
    escalation: {
      slack: string;
      pagerduty_svc: string;
    };
    [key: string]: any;
  };
}

export interface ResourceYaml {
  version: string;
  metadata: {
    name: string;
    team: string;
    project: string;
    owner_contact: string;
    [key: string]: any;
  };
  environments: Array<{
    name: string;
    resources: Array<{
      name: string;
      type: string;
      spec: Record<string, any>;
      [key: string]: any;
    }>;
    [key: string]: any;
  }>;
  [key: string]: any;
}

export interface ReactorChatMessage {
  __typename: "ReactorChatMessage";
  sessionId: string;
  id: string;
  role: string | "user" | "assistant" | "tool" | "system";
  content: string | any;
  component: string;
  props: any;
  propsMap: any;
  tool_calls: any[];
  tool_results: any[];
  refusal: string;
  rating: number;
  timestamp: Date;
  audio: string;
  images: any[];
  annotations: any[];
}