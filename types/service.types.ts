import type { LanguagePreference, ResponseLanguageState } from '../services/reactor/language/responseLanguage';
import Reactory from '@reactorynet/reactory-core';
import OpenAI from "openai"
import GoogleGenAI from "google-genai";
import { TReactorConversationDocument, TReactorConversationModel, ReactorConversationHistoryItem } from "../models/ReactorChatState"
import { AIAudioChatParams, AIChatCompletion, AIChatParams, AIFile, AIFineTuningEvent, AIFineTuningJob, AIImage, AIImageGenerationParams, AIListResponse, AIModel, CreateAIFineTuningJobParams, ReactorCatalogJobStatus, ReactorDataNode, ReactorNode, ReactorNodeCategory, ReactorNodeLink, ReactorNodeType, ReactorProviderConfig, ReactorSubgraph, ReactorSubgraphOptions } from "./model.types"
import { PagingRequest, PagingResult } from "@reactory/server-core/database/types"
import { ObjectId } from "mongodb"
import { ChatState, MacroComponentDefinition, MacroToolDefinition, Schema, ToolApprovalMode } from '../ai/openai/types/chat';
import { ReactoryFileDocument, ReactoryFileModel } from '@reactory/server-modules/reactory-core/models/CoreFile';
import { PromptMergeStrategy, StreamingMode } from '../services/reactor/types/streaming.types';

/**
 * Async source of a (possibly short-lived) API key. Called once per request by
 * clients that support it, so the key can be refreshed between requests.
 */
export type ApiKeyProvider = () => Promise<string>;


export type KnownAIProviders = "openai" | "google" | "azure" | "xai" | "anthropic" | "cohere" | "mistral" | "meta" | "deepmind" | "copilot" | "azure-openai" | "ollama";

export type OpenAIModel = {
  id: string
  object: "model"
  created: number
  owned_by: string
}

export type OpenAIListResponse<T> = { 
  data: T[]
  object: "list",
  has_more?: boolean
}

export interface ListFineTuningJobParams {
  after?: string
  limit?: number
}


/**
 * The FineTuningObjectJob type is used to define the parameters that are used
 * for fine tuning an OpenAI model.
 * 
 * Example:
  ```ts
  {
    "object": "fine_tuning.job",
    "id": "ftjob-abc123",
    "model": "davinci-002",
    "created_at": 1692661014,
    "finished_at": 1692661190,
    "fine_tuned_model": "ft:davinci-002:my-org:custom_suffix:7q8mpxmy",
    "organization_id": "org-123",
    "result_files": [
        "file-abc123"
    ],
    "status": "succeeded",
    "validation_file": null,
    "training_file": "file-abc123",
    "hyperparameters": {
        "n_epochs": 4,
    },
    "trained_tokens": 5768
  }
  ```
 */
export type FineTuningObjectJob = {
  /**
   * The object type, which is always "fine_tuning.job".
   */
  object: string
  /**
   * The unique identifier for the fine-tuning job which can be referenced on the API endpoints
   */
  id: string
  /**
   * The base that the model that is being fine-tuned is based on.
   */
  model: string
  /**
   * The date and time the fine-tuning job was created.
   */
  created_at: number
  /**
   * The date and time the fine-tuning job was finished.
   */
  finished_at: number
  /**
   * The fine-tuned model id that was created.
   */
  fine_tuned_model: string
  /**
   * The organization that the fine-tuning job was created for.
   */
  organization_id: string
  /**
   * The result files that were created for the fine-tuning job.
   */
  result_files: string[]
  /**
   * The status of the fine-tuning job.
   */
  status: string
  /**
   * The validation file that was used for the fine-tuning job.
   */
  validation_file: string | null
  /**
   * The training file that was used for the fine-tuning job.
   */
  training_file: string
  /**
   * The hyperparameters used for the fine-tuning job. See the fine-tuning guide for more details.
   */
  hyperparameters: {
    /**
     * The number of epochs to train the model for. An epoch refers to one full cycle through the training dataset. "auto" decides the optimal number of epochs based on the size of the dataset. If setting the number manually, we support any number between 1 and 50 epochs.
     */
    n_epochs: number
  }  

  trained_tokens: number
}

export interface CreateFineTuningJobParams {
  model: string
  training_file: string
  validation_file?: string
  hyperparameters?: {
    n_epochs?: number
  }
  suffix?: string
}

export interface FineTuningEvent {
  id: string
  created_at: number
  level: string
  message: string
  object: string
}

export interface OpenAIFile {
  id: string
  object: "file",
  bytes: number
  created_at: number
  filename: string
  purpose: string | "fine-tune" | "fine-tune-results"  
  status_details: string
  url: string

}

export interface OpenAIImage {
  b64_json?: string
  url?: string
}

export interface OpenAIImageGenerationResult {
  created: number
  data: Partial<OpenAIImage>[]
}

export interface ImageParams { 
  n: number
  response_format: "url" | "b64_json"
  size: string | "256x256" | "512x512" | "1024x1024"
  user: string
}

export interface ImageGenerationParams extends ImageParams {
  prompt: string  
}

export interface ImageVariantParams extends ImageParams {
  image: string
}

export interface ImageExtensionParams extends ImageGenerationParams, ImageVariantParams {  
  mask?: string
}

export interface ChatParams { 
  personaId: string
  message: string
  chatSessionId?: string,
  streamingMode?: StreamingMode,
  /** When false, the provider should not persist history/state (ReactorConversationService handles it). */
  persistState?: boolean
}

export interface AudioChatParams extends ChatParams {
  audio: string | Buffer[]
  format: "mp3" | "wav" | "ogg"
}

export interface IOpenAIServiceProps extends Reactory.Service.IReactoryServiceProps {
  /**
   * The OpenAI API key to use for the service
   */
  apiKey: string
  /**
   * The OpenAI API endpoint to use for the service
   */
  apiEndpoint: string
  /**
   * The OpenAI API version to use for the service
   */
  apiVersion: string
  /**
   * The OpenAI API organization id to use for the service
   */
  apiOrganizationId?: string
  /**
   * The OpenAI API base url to use for the service
   */
  apiBaseURL?: string
  
  /**
   * The chat session id to use for the service instance
   */
  chatSessionId?: string
  /**
   * The persona id to use for the service insstance. Defaults to "reactor"
   */
  personaId?: string

  /**
   * The streaming mode to use for the service instance. Defaults to StreamingMode.NONE
   */
  streamingMode?: StreamingMode
}


/**
 * The OpenAI API service interface defines the methods that are available for
 * OpenAI API. These are based on the OpenAI API endpoints that are
 * documented here: https://platform.openai.com/docs/api-reference/introduction
 * @name IOpenAPIService
 */
export interface IOpenAIService extends Reactory.Service.IReactoryService {

  initialize(chatSessionId: string, persona: IAIPersona, languageSnapshot?: ResponseLanguageState): Promise<void>;
  /** How to cache the next request; see AIProviderBase. */
  configurePromptCaching(caching?: import('../services/reactor/promptCache').ResolvedPromptCaching): void;
  readonly requestModelId?: string;
  takePromptCacheState(): import('../services/reactor/promptCacheMarkers').PromptCacheState | undefined;
  // Fine Tuning API Methods
  createFineTuningJob(params: CreateFineTuningJobParams): Promise<FineTuningObjectJob>;

  listFineTuningJobs(params: ListFineTuningJobParams): Promise<FineTuningObjectJob[]>;

  getFineTuningJob(jobId: string): Promise<FineTuningObjectJob>;

  cancelFineTuningJob(jobId: string): Promise<FineTuningObjectJob>;

  listFineTuningEvents(jobId: string): Promise<FineTuningEvent[]>;

  listFiles(): Promise<OpenAIFile[]>;

  uploadFile(filename: string, purpose: string): Promise<OpenAIFile>;

  deleteFile(fileId: string): Promise<OpenAIFile>;

  getFile(fileId: string): Promise<OpenAIFile>;

  getFileContents(fileId: string): Promise<string>;

  generateImage(params: ImageGenerationParams): Promise<OpenAIListResponse<OpenAIImage>>;

  extendImage(params: ImageExtensionParams): Promise<OpenAIListResponse<OpenAIImage>>;

  listModels(): Promise<OpenAIListResponse<OpenAIModel>>;

  chat(params: ChatParams) : Promise<OpenAI.Chat.Completions.ChatCompletion>;

  chatAudio(params: AudioChatParams) : Promise<OpenAI.Chat.Completions.ChatCompletion>;

  speech2Text(audio: string | Buffer[]): Promise<string>;
}


/**
 * Defines the object shape of the AI Appearance
 */
export interface IAIAppearanceArtefact {
    type: 'wiremesh' | 'mesh' | 'material' | 'texture' | 'shader' | 'geometry' | 'scene';
    name?: string;
    format?: string;
    data?: string | Record<string, unknown>;
    url?: string;
}

/** Speech routing, distinct from the persona's LLM providerId. No credentials or URLs. */
export interface IAgentVoiceMapping {
    language: string;
    providerId: string;
    engine: string;
    voiceId: string;
    speed?: number;
}

export interface IAIAppearance {
    voice?: string[];
    voiceMappings?: IAgentVoiceMapping[];
    face?: string[];
    hair?: string[];
    body?: string[];
    clothes?: string[];
    accessories?: string[];
    metrics?: {
      height?: number;
      weight?: number;
      age?: number;
    };
    skin?: {
      color: string;
      tone: string;
    };
    artefacts?: IAIAppearanceArtefact[];
    background?: [{
      src: string;
      type: "image" | "video" | "audio";
      order: number;
      options?: {
        image?: {
          alpha?: number;
          brightness?: number;
          contrast?: number;
          blur?: number;
          grayscale?: number;
          hueRotate?: number;
          invert?: number;
          opacity?: number;
          saturate?: number;
          sepia?: number;
          chromaKey?: string;
        };
        time: {
          loop?: boolean;
          loopStart?: number;
          loopEnd?: number;
        }
        audio?: {
          volume?: number;  
          mute?: boolean;
          autoplay?: boolean;
        }
        controls?: boolean;
      }
    }];
}

export interface IAIPersonaPromptTemplate {
  /**
   * The content of the prompt.
   *
   * For YAML personas the content may contain loader directives — e.g.
   * `${buildSystemPrompt()}` — which the PersonaLoaderService materialises at load
   * time from the persona's `persona`/`features` markdown, tools, resources and
   * role capabilities. Conversation-level variables (user, session, partner, …) are
   * interpolated later, when the chat session starts.
   */
  content?: string;
  /**
   * Optional list of files whose contents are concatenated, in sequence, to form the
   * prompt content. Relative paths resolve against the directory holding the
   * persona's `agent.yaml`. When `content` is also present it is appended after the
   * assembled files.
   */
  files?: string[];
  /**
   * String used to join the assembled `files` (and any trailing `content`).
   * Defaults to a blank line (`"\n\n"`).
   */
  separator?: string;
  /**
   * The variables that are available in the prompt
   */
  variables?: string[];
  /**
   * The parameters that are available in the prompt
   */
  parameters?: Schema;
  /**
   * The form that is used to render the input fields for the prompt
   */
  formFqn?: Reactory.FQN;
  /**
   * The role of the prompt
   */
  /**
   * The role of the prompt
   */
  role: "user" | "assistant" | "system" | "tool";
}

export interface OpenAIModelConfig { }
export interface xAIModelConfig { }
export interface AzureModelConfig { }
export interface GoogleModelConfig { }
export type KnownAIModelConfigs = OpenAIModelConfig | xAIModelConfig | GoogleModelConfig | AzureModelConfig;

export interface IAIPersonaResource {
  id: string;
  name: string;
  description?: string;
  type: "file" | "image" | "video" | "audio" | "text" | "code" | "url" | "directory";
  url?: string;
  content?: string;
  created: Date;
}

export interface IToolProfile {
  name: string;
  description: string;
  tools: string[];
}

/**
 * Where the effective content of a persona was resolved from.
 *
 * - `module`   — the module's own `ai/persona` defaults (registry).
 * - `operator` — the process operator's `~/.reactor/ai/persona` overrides.
 * - `user`     — the calling user's `profiles/<userId>/reactor/ai/persona` overrides.
 */
export interface IAIPersonaSource {
  source: 'module' | 'operator' | 'user';
  /** Absolute directory the layer was read from. */
  path: string;
}

/**
 * Defines the shape fo the AI Persona object
 */
export interface IAIPersona {
  id: string;
  /**
   * Where the effective persona content was resolved from for the current request.
   *
   * Only present when a layer above the module default was applied (the operator
   * `~/.reactor` layer and/or the calling user's profile layer). Clients can use the
   * `user` entry to badge a persona as personal to the signed-in user.
   */
  personaSources?: IAIPersonaSource[];
  /**
   * Free-form metadata. `userScoped: true` marks a persona that exists only in the
   * calling user's profile (a profile-only persona).
   */
  metadata?: Record<string, any>;
  modelId?: string;
  /**
   * Tool profiles allow the agent to have different sets of tools enabled dynamically.
   */
  toolProfiles?: IToolProfile[];
  /**
   * Model configuration is model configuration specific to the provider used.
   */
  modelConfig?: any;
  /**
   * The message configuration is used for message specifc configuration.
   */
  messageConfig?: any;
  providerId?: string;
  nameSpace: string;
  name: string;
  version: string;
  description?: string;
  defaultGreeting?: string;
  persona: string;
  features: string;
  avatar?: string;
  appearance?: IAIAppearance;
  /**
   * Maximum number of tokens allowed for this persona's conversations
   * @deprecated Max tokens is determined by the model and provider.
   */
  maxTokens?: number;
  prompts?: {
    [key: string]: IAIPersonaPromptTemplate
  },
  config? : {
    apiKey?: string;
    /**
     * Default search indexes for the generic `searchContent` macro when the
     * model passes none (Providers Session 08). No global fallback exists —
     * personas that rely on well-known indexes declare them here.
     */
    defaultSearchIndexes?: string[];
    apiOrg?: string;
    apiEndpoint?: string;
    apiVersion?: string;
    apiBaseURL?: string;
    /**
     * Runtime-only, copied from resolved credentials that carry one (see
     * `ReactorProviderService.resolveProviderCredentials`). When present,
     * OpenAIService hands it to the SDK instead of `apiKey` so every request
     * gets a current key. Never persisted; a non-function value is ignored.
     */
    apiKeyProvider?: ApiKeyProvider;
    /**
     * Per-persona streaming pace configuration.
     * Controls how fast streamed tokens are delivered to the client.
     * Omitted values fall back to system defaults (~250 WPM).
     */
    streamingPace?: {
      minChunkSize?: number;
      maxChunkSize?: number;
      targetIntervalMs?: number;
      flushTimeoutMs?: number;
    };
    [key: string]: any;
  },
  tools?: MacroToolDefinition[]
  macros?: MacroComponentDefinition<unknown>[]
  resources?: {
    id: string;
    name: string;
    description?: string;
    type: "file" | "image" | "video" | "audio" | "text" | "code" | "url" | "directory";
    url?: string;
    content?: string;
    created: Date;
  }[];
  tags?: string[];
}

/**
 * The AI Persona Provider service interface defines the methods that are available for
 * AI Persona configuration and management.
 */
export interface IAIPersonaProviderService { 
  
    /**
    * Returns a list of all the personas that are available for the user.
    * @returns {Promise<Persona[]>} A promise that resolves to a list of personas.
    */
    listPersonas(): Promise<IAIPersona[]>;
  
    /**
    * Returns a list of all the personas that are available for the user.
    * @returns {Promise<Persona[]>} A promise that resolves to a list of personas.
    */
    getPersona(id: string): Promise<IAIPersona>;
  
    /**
    * Creates a new persona for the user.
    * @param {CreatePersonaParams} params The parameters for creating the persona.
    * @returns {Promise<Persona>} A promise that resolves to the created persona.
    */
    createPersona(params: IAIPersona): Promise<IAIPersona>;
  
    /**
    * Updates an existing persona for the user.
    * @param {UpdatePersonaParams} params The parameters for updating the persona.
    * @returns {Promise<Persona>} A promise that resolves to the updated persona.
    */
    updatePersona(params: IAIPersona): Promise<IAIPersona>;
  
    /**
    * Deletes an existing persona for the user.
    * @param {string} id The id of the persona to delete.
    * @returns {Promise<Persona>} A promise that resolves to the deleted persona.
    */
    deletePersona(id: string): Promise<IAIPersona>;

    /**
    * Loads an AI persona from a YAML string or file path, registers it in
    * the model registry, and returns the resulting persona.
    * @param yamlContentOrFilePath - A YAML string or filesystem path
    * @param options - When fromFile is true, the first argument is treated as a file path
    * @returns The parsed and registered persona
    */
    loadPersonaYaml(yamlContentOrFilePath: string, options?: { fromFile?: boolean }): Promise<IAIPersona>;
}

export type ReactorInitiateSSEResponse = {
  __typename: 'ReactorInitiateSSE',
  sessionId: string,
  endpoint: string,
  token: string,
  status: string,
  expiry: Date,
  headers: any
}

export type ReactorErrorResponse = {
  __typename: 'ReactorErrorResponse',
  code: string,
  message: string,
  details: any,
  timestamp: Date,
  recoverable: boolean,
  suggestion: string
}

export type ReactorChatState = ChatState & {
  __typename: 'ReactorChatState',
  macros: MacroComponentDefinition<unknown>[],
  tools: MacroToolDefinition[]
}

export type ReactorInitChatResponse = ReactorChatState | ReactorErrorResponse | ReactorInitiateSSEResponse;

/**
 * The descriptive metadata that can be set on a conversation and surfaced in
 * the chat history. Every field is optional: only the fields supplied are
 * updated, leaving the rest of the conversation metadata untouched.
 */
export interface UpdateChatDataInput {
  /** A short, human readable title for the conversation (max ~80 chars). */
  title?: string;
  /** A 1-2 sentence summary of what the conversation is about. */
  summary?: string;
  /** Free-form tags for grouping and discovery. Replaces the existing tag list when supplied. */
  tags?: string[];
  /** Material icon name describing the conversation status (e.g. "check_circle"). */
  icon?: string;
  /** Hex colour code used to tint the status icon (e.g. "#2e7d32"). */
  color?: string;
}

/**
 * Service interface for managing AI-powered chat conversations within the Reactor system.
 * 
 * Provides methods for starting chat sessions, executing macros and tools, attaching images,
 * deleting chat sessions, and sending messages. Designed to facilitate conversational workflows
 * with support for extensible macros, tools, and persona-based interactions.
 */
export interface IReactorConversationsService extends Reactory.Service.IReactoryService{ 
  /**
   * Initializes the chat session for the user.
   * 
   * Use this call when you want to specify the tools and macros. If you do not need to provide
   * client tools and macros then you can just start to sendMessages to the chat session. If no chat 
   * session is found then a new one will be created.
   * @param args 
   */
  startChatSession(args: {
    language?: string;
    languagePreference?: LanguagePreference;
    personaId: string,
    macros: Partial<MacroComponentDefinition<unknown>>,
    tools: Partial<MacroToolDefinition>[],
    systemPrompt: string,
    streamingMode: StreamingMode,
    promptMergeStrategy: PromptMergeStrategy,
    toolApprovalMode: ToolApprovalMode,
    contextFromSessionId?: string,
  }): Promise<ReactorInitChatResponse>;

  /**
   * Loads a chat session by its ID.
   * This method retrieves the chat session model from the database
   */
  loadChatSession(chatSessionId: string): Promise<TReactorConversationDocument | null>;

  /**
   * Gets a chat session by its ID without user authentication.
   * This method is designed for external access like GraphQL resolvers.
   */
  getChatSession(args: {
    id: string;
    loadOptions?: {
      showAllFiles?: boolean;
      /** Maximum history items to return. Defaults to 100, capped at 500. */
      historyLimit?: number;
      /** Cursor: return items strictly older than the history item with this id. */
      before?: string;
      /** Include raw role:"tool" messages. Defaults to false. */
      includeToolMessages?: boolean;
      /** Include archived (displaced) messages. Defaults to false. */
      includeArchived?: boolean;
    };
  }): Promise<TReactorConversationDocument & {
    context?: Reactory.Server.IReactoryContext;
    historyWindow?: {
      total: number;
      returned: number;
      hasMoreBefore: boolean;
      oldestId?: string | null;
      newestId?: string | null;
    };
  }>;

  /**
   * Retrieves a page of older history items for a conversation, for a
   * "load earlier messages" affordance. Pages are system-free and anchored so
   * the oldest item is a `user` message.
   */
  getConversationHistoryPage(args: {
    id: string;
    before?: string;
    limit?: number;
    /** Include archived (displaced) messages. Defaults to false. */
    includeArchived?: boolean;
  }): Promise<{
    id: string;
    items: any[];
    window: {
      total: number;
      returned: number;
      hasMoreBefore: boolean;
      oldestId?: string | null;
      newestId?: string | null;
    };
  }>;

  /**
   * Retrieves the messages displaced from a conversation by truncation or
   * compaction (archived rows), oldest first, for an "earlier, compacted"
   * expander. Unlike getConversationHistoryPage this is not anchored to a
   * `user` message and returns only archived items.
   */
  getArchivedHistoryPage(args: { id: string; limit?: number }): Promise<{
    id: string;
    items: any[];
    window: {
      total: number;
      returned: number;
      hasMoreBefore: boolean;
      oldestId?: string | null;
      newestId?: string | null;
    };
  }>;

  /**
   * Sets the tool approval mode for the chat session.
   * This allows you to control how tools are approved for use in the chat session.
   * @param chatSessionId 
   * @param toolApprovalMode 
   */
  setChatToolApprovalMode(chatSessionId: string, toolApprovalMode: ToolApprovalMode): Promise<any>;

  /**
   * Updates the active tools list for a chat session.
   * @param chatSessionId 
   * @param toolNames 
   */
  updateChatTools(chatSessionId: string, toolNames: string[]): Promise<any>;

  /**
   * Persist the side panel state for a chat session.
   */
  setSidePanelState(chatSessionId: string, sidePanelState: any): Promise<any>;

  /**
   * Update the descriptive metadata (title, summary, tags, icon, colour) for a
   * chat session. Only the fields supplied in `data` are written; omitted
   * fields are left as-is. Used by the `updateChatData` tool so the agent can
   * maintain quality titles and status signalling during the chat flow.
   * @param chatSessionId - The conversation to update
   * @param data - The subset of metadata fields to change
   */
  updateChatData(chatSessionId: string, data: UpdateChatDataInput): Promise<any>;

  /**
   * Sets the maximum number of auto tool call iterations before pausing for user confirmation.
   * When null, the server default is used.
   * @param chatSessionId
   * @param maxToolIterations
   */
  setChatMaxToolIterations(chatSessionId: string, maxToolIterations: number): Promise<any>;

  /**
   * Continue tool execution after the agent paused due to reaching the max tool iteration limit.
   * Reloads the conversation, checks for pending tool_calls in the last assistant message,
   * and re-enters the tool execution loop.
   * @param chatSessionId
   * @param personaId
   * @param maxToolIterations - Optional new limit to apply before resuming
   * @param streamingMode - Optional streaming mode override
   */
  continueToolExecution(chatSessionId: string, personaId: string, maxToolIterations?: number, streamingMode?: any): Promise<any>;

  /**
   * Sets the model and/or provider for an existing chat session.
   * This persists the override so it survives page reloads and is used
   * for subsequent messages and tool executions.
   * @param chatSessionId
   * @param modelId - New model ID (optional)
   * @param providerId - New provider ID (optional)
   */
  setChatModelProvider(chatSessionId: string, modelId?: string, providerId?: string): Promise<any>;

  /**
   * Resolves the token budget a conversation must be CREATED with.
   *
   * Delegated (sub-agent) conversations must be created with a real limit: a
   * conversation created with `maxTokens: null` never applies its model's declared
   * context window, so its run grows until the provider's hard ceiling kills it
   * mid-task (ticket REACTORY-302016408/20261104/1630018038).
   *
   * `maxTokens` is always a positive number. `authoritative` reports whether it came
   * from the model's declared `contextLength`; a non-authoritative or unresolved
   * answer is logged at WARN naming the conversation, model and provider before the
   * documented conservative fallback is applied.
   */
  resolveConversationBudget(input: {
    conversationId?: string;
    modelId?: string;
    providerId?: string;
  }): Promise<{
    maxTokens: number;
    source: IModelContextLengthResolution["source"];
    authoritative: boolean;
  }>;

  /**
   * Sets the maximum number of tokens for the chat session.
   * This allows you to control the token limit for the conversation.
   * @param chatSessionId 
   * @param maxTokens 
   */
  setChatMaxTokens(chatSessionId: string, maxTokens: number): Promise<any>;

  /**
   * Gets the current token count and usage information for the chat session.
   * @param chatSessionId 
   */
  getChatTokenCount(chatSessionId: string): Promise<{
    currentTokens: number;
    maxTokens: number | null;
    exceedsLimit: boolean;
    percentageUsed: number;
  }>;

  /**
   * Gets the full conversation history including truncated messages for analysis.
   * This combines the active history with truncated history in chronological order.
   * @param chatSessionId 
   */
  getFullConversationHistory(chatSessionId: string): Promise<{
    fullHistory: ReactorConversationHistoryItem[];
    activeHistory: ReactorConversationHistoryItem[];
    truncatedHistory: ReactorConversationHistoryItem[];
    statistics: {
      totalMessages: number;
      activeMessages: number;
      truncatedMessages: number;
      totalTokens: number;
      activeTokens: number;
      truncatedTokens: number;
    };
  }>;

  /**
   * Gets a list of conversations for the user.
   * @param args 
   */
  getConversations(args: {
    filter?: { personaId?: string; userId?: string; modelId?: string };
  }): Promise<TReactorConversationDocument[]>;

  /**
   * Clear the truncated history for a conversation.
   * This can be used for cleanup or when you want to free up storage.
   * @param chatSessionId 
   */
  clearTruncatedHistory(chatSessionId: string): Promise<{
    clearedMessages: number;
    clearedTokens: number;
  }>;

  /**
   * Manually trigger conversation compaction. The LLM summarizes older messages
   * which are archived to truncatedHistory and replaced with a summary.
   */
  compactConversation(chatSessionId: string): Promise<{
    success: boolean;
    messagesArchived: number;
    tokensBefore: number;
    tokensAfter: number;
    usedFallback: boolean;
    error?: string;
  }>; 
  
  /**
   * Execute a macro string using the macro system.
   * @param args 
   */
  executeMacro(args: { 
    // The macro to execute, passed as it is in the macro registry
    // i.e. "reactor.macro.greet" or by it's alias "greet"
    macro: string, 
    // The persona id to use for the macro
    personaId: string, 
    // The chat session id to use for the macro
    chatSessionId: string,
    // The arguments to pass to the macro
    args?: any 
  }): Promise<any>;

  /**
   * Execute a system tool using the tool registry that 
   * is available for the user.
   * @param args 
   */
  executeTool(args: {
    // The tool to execute, passed as it is in the macro registry
    // i.e. "reactor.macro.greet" or by it's alias "greet"
    tool: string, 
    // The persona id to use for the macro
    personaId: string, 
    // The chat session id to use for the macro
    chatSessionId: string,
    // The arguments to pass to the macro
    args?: any 
  }): Promise<any>;

  /**
   * Reports the completion of client-side tool executions.
   * Persists the real results (replacing placeholders) and optionally
   * continues the AI processing loop.
   */
  completeClientToolCalls(args: {
    chatSessionId: string;
    personaId: string;
    results: Array<{
      toolCallId: string;
      toolName: string;
      result?: any;
      isError?: boolean;
      error?: string;
      decision?: 'approved' | 'declined' | 'instructed';
      userInstruction?: string;
    }>;
    continueProcessing?: boolean;
    streamingMode?: StreamingMode;
  }): Promise<any>;

  /**
   * Interrupts an in-progress auto tool execution loop.
   * Sets an interrupt flag on the conversation so the server-side tool loop
   * breaks at the next iteration boundary. Persists a summary message and
   * notifies the client via SSE.
   * @param chatSessionId
   * @param personaId
   * @param reason - Optional user-provided reason for the interruption
   */
  interruptToolExecution(chatSessionId: string, personaId: string, reason?: string): Promise<any>;

  attachImage(args: { 
    image: string, 
    personaId: string, 
    chatSessionId: string 
  }): Promise<any>;
  deleteChatSession(args: { id: string }): Promise<any>;
  deleteToolCall(chatSessionId: string, toolCallId: string, messageId?: string): Promise<boolean>;
  
  /**
   * Attaches files to the chat session. This can be used to attach files to the chat session
   * for later retrieval or processing.
   * @param args 
   */
  attachFiles(args: {
    files: ReactoryFileDocument[],    
    chatSessionId: string
  }): Promise<any>;

  /**
   * Attaches a user file to the chat session using the file path and user file ID.
   * @param sessionId - The chat session ID
   * @param userFileId - The user file ID
   * @param path - The file path
   */
  attachUserFileToSession(
    sessionId: string,
    userFileId: string,
    path: string,
    options?: { description?: string; referenceOnly?: boolean }
  ): Promise<any>;

  /**
   * Detaches a user file from the chat session using the file path and user file ID.
   * @param sessionId - The chat session ID
   * @param userFileId - The user file ID  
   * @param path - The file path
   */
  detachUserFileFromSession(sessionId: string,
    userFileId: string, 
    path: string, 
    deleteFile?: boolean): Promise<any>;

  pinFolderToSession(sessionId: string, folderPath: string, folderName: string): Promise<any>;

  unpinFolderFromSession(sessionId: string, folderPath: string): Promise<any>;

  /**
   * Pins a system graph perspective (and optionally a focus node) to the chat
   * session by injecting a background user message — no inference is run.
   */
  pinGraphPerspectiveToSession(sessionId: string, perspective: {
    label: string;
    kind?: string;
    rootId?: number;
    nodeId?: number;
    nodeName?: string;
    nodeType?: string;
  }): Promise<any>;

  /**
   * Sends a message to the chat session. If no chat session is found then a new one will be created.
   * @param args 
   */
  sendMessage(args: {
    language?: string;
    languagePreference?: LanguagePreference;
    message: string,
    personaId: string,
    chatSessionId?: string,
    tool_results?: Record<string, any>,
    streamingMode: StreamingMode,
    toolApprovalMode?: ToolApprovalMode,
    parentSessionId?: string,
    /** Optional normalized, provider-agnostic augmented config for this turn. */
    providerConfig?: ReactorProviderConfig,
  }): Promise<any>;

  /**
   * Send a message using one of the persona's named "canned prompts". The prompt
   * template's content is rendered with `variables` and delegated to sendMessage.
   * Returns a ReactorErrorResponse (not thrown) when the persona or prompt key is
   * unknown, or when a template variable is missing.
   */
  sendCannedPrompt(args: {
    personaId: string,
    promptKey: string,
    variables?: Record<string, any>,
    chatSessionId?: string,
    role?: string,
    streamingMode?: StreamingMode,
    modelId?: string,
    providerId?: string,
    toolApprovalMode?: ToolApprovalMode,
    parentSessionId?: string,
    providerConfig?: ReactorProviderConfig,
  }): Promise<any>;
}

export type KnownLanguages =
  | "python" | "javascript" | "typescript" | "java" | "csharp" | "c" | "cpp" | "go" | "rust" | "swift" | "kotlin" | "dart" | "php" | "ruby" | "perl" | "shell" | "powershell" | "bash" | "zsh" | "groovy";

export type KnownBuildSystems =
  | "gradle" | "maven" | "ant" | "nodejs" | "make" | "cmake" | "webpack" | "gulp" | "grunt" | "terraform" | "config";

export type KnownPlatforms =
  | "reactjs" | "react-native" | "react-server-side" | "flutter" | "android" | "ios" | "web" | "unity" | "unreal" | "blazor" | "dotnet" | "aspnet" | "nextjs" | "nuxtjs" | "angular" | "angularjs" | "vue" | "vuejs" | "svelte";

export type KnownLibraries =
  | "spring-boot" | "flask" | "django" | "fastapi" | "laravel" | "symfony" | "codeigniter" | "cakephp" | "zend" | "yii" | "fuelphp" | "d3" | "three";

export type KnownConfigTypes = 
  | "backstage" | "docker" | "kubernetes" | "helm" | "ansible" | "chef" | "puppet" | "saltstack" | "vagrant" | "cloudformation" | "terraform" | "jsonnet";

export type KnownDataSystems = 
  | "tsql" | "mysql" | "postgresql" | "mongodb" | "cassandra" | "redis" | "elasticsearch" | "solr" | "neo4j" | "influxdb" | "clickhouse" | "hadoop" | "spark";

export type KnownMarkupStyles = "html" | "css" | "scss" | "less" | "sass" | "stylus";

export type KnownOfficeApps = "excel" | "word" | "powerpoint" | "outlook" | "access" | "visio" | "project" | "onenote";

export type KnownCADApps = "blender" | "maya" | "3dsmax" | "autocad" | "solidworks" | "catia" | "nx" | "creo";

export type KnownDataFormats = "text" | "csv" | "json" | "xml" | "yaml" | "toml" | "ini" | "protobuf" | "avro" | "parquet" | "orc";

export type KnownWebAPIs = "rest" | "graphql" | "soap" | "websocket" | "grpc" | "openapi" | "swagger";

export type KnownVisualizationLibs = "d3" | "three";

/**
 * Prose/document project types. "documentation" marks a project whose primary
 * artifacts are documents (a docs site, a handbook, an RFC archive); the others
 * name the document dialect(s) found in it.
 */
export type KnownDocumentTypes =
  | "documentation" | "markdown" | "mdx" | "asciidoc" | "restructuredtext" | "plaintext";

export type KnownReactorProjectTypes =
  | KnownLanguages
  | KnownBuildSystems
  | KnownPlatforms
  | KnownLibraries
  | KnownMarkupStyles
  | KnownOfficeApps
  | KnownCADApps
  | KnownDataFormats
  | KnownWebAPIs
  | KnownConfigTypes
  | KnownDataSystems
  | KnownDocumentTypes

export interface IReactorProjectPathSpec {
  id: number;
  path: string;
  filter: string;
  type: string;
}

export interface IReactorProjectFileSpec {
  id?: number;
  path: string;
  type: string;
  content?: string;
}

export enum ReactorProjectDeploymentStatus { 
  PENDING,
  DEPLOYING,
  SUCCESS,
  FAILED,
  ROLLBACK
}

export interface ReactorProjectDeployment { 
  id: number | string;
  environment: string; // Environment where the project is deployed (e.g., dev, staging, prod)
  status: ReactorProjectDeploymentStatus
  name: string; // Name of the deployment
  description?: string; // Description of the deployment
  version: string; // Version of the project being deployed
  ciProvider: string; // CI/CD provider used for deployment (e.g., GitHub Actions, Jenkins, GitLab CI)
  ciBranch: string; // Branch used for the deployment
  ciPipeline: string; // CI/CD pipeline name
  ciBuildId: string; // CI/CD build identifier
  ciBuildUrl: string; // URL to the CI/CD build
  commitHash: string; // Commit hash of the code being deployed
  commitMessage: string; // Commit message of the code being deployed
  commitAuthor: string; // Author of the commit being deployed
  created: Date; // When the deployment was created
  updated: Date; // When the deployment was last updated
}

export enum ReactorProjectDashboardType {
  CHART,
  TABLE,
  MAP,
  TEXT,
  CUSTOM,
  LINK,
}

export interface ReactorProjectDashboard {
  id: number
  name: string
  description?: string
  component?: string
  componentProps?: any
  url: string
  type: ReactorProjectDashboardType
  created: Date
  updated: Date
}

export interface ReactorProjectNote {
  id: number
  title: string
  content: string
  format: "markdown" | "html" | "text"; // Format of the note content
  createdBy: Reactory.Models.TUser // User who created the note
  created: Date // When the note was created
  updated?: Date // When the note was last updated
}

/*
// Enum is used to represent the status of a project.
// This status is used to track the lifecycle of a project, such as whether it is active,
// inactive, archived, or deprecated.
*/ 
export enum ReactorProjectStatus {
  ACTIVE = 'ACTIVE',
  INACTIVE = 'INACTIVE',
  ARCHIVED = 'ARCHIVED',
  DEPRECATED = 'DEPRECATED',
}

// """
// Enum is used to represent the processing status of a project.
// This status is used to track the progress of project ingestion, analysis, and other processing tasks.
// """
export enum ReactorProjectProcessingStatus {
  PENDING,
  PROCESSING,
  COMPLETED,
  FAILED,
  CANCELLED,
}

export interface ReactorProjectProcessingEntry {
  id: any;
  projectId: number | string; // Reference to the project
  status: ReactorProjectProcessingStatus; // Status of the processing
  started?: Date; // When the processing started
  completed?: Date; // When the processing completed, if applicable
  errors?: string[]; // Error message if processing failed
  notes?: string; // Additional details about the processing
}

export interface ReactorProjectDocumentation {
  id: number;
  title: string;
  url?: string;
  content?: string;
  path?: string
  format: "markdown" | "html" | "text" | "pdf" | "docx" | "doc" | "xls" | "xlsx" | "ppt" | "pptx" | "csv"; // Format of the documentation
  createdBy: Reactory.Models.TUser; // User who created the documentation
  created: Date; // When the documentation was created
  updated?: Date; // When the documentation was last updated
}

export interface ReactorSlackChannel { 
  id: string;
  name: string;
  description?: string;
}

export interface IProjectProcessorConfig {
  id: string;
  processor: Reactory.FQN;
  options?: any; // Options for the processor
}

/**
 * Describes an **external source** a project graphs instead of (or alongside)
 * a repository on disk - a Jira site, a database connection, etc. External
 * sources are registered (never auto-detected, invariant P3), and providers
 * resolve credentials at runtime from partner settings via `settingKey`
 * (invariant P2: no credentials are ever stored on the project or its nodes).
 */
export interface IReactorProjectSourceSpec {
  /** Identity scheme of the source kind: 'jira' | 'db' | ... */
  scheme: string;
  /** Stable source-instance identifier (site host, connectionId). */
  sourceKey: string;
  /** Partner setting key holding credentials/connection config. */
  settingKey?: string;
  /** Provider-specific scope options (projectKeys, jql, schemas, ...). */
  options?: any;
  /**
   * Cron expression for scheduled re-sync (5/6 field, cron-parser syntax).
   * Evaluated against `project.lastSync` by `syncDueExternalSources`.
   */
  syncSchedule?: string;
}

export interface IReactorProjectMetrics {
  /** The project the row is for. */
  projectId?: string | null;
  /** The end of the measured window. */
  date: Date;
  /** The start of the measured window. */
  startDate?: Date | null;
  // Null means "not measured": nothing has ever reported that kind for the project.
  incidents: number | null;
  errors: number | null;
  deployments: number | null;
  activeDeployments: number | null;
  openPullRequests: number | null;
  closedPullRequests: number | null;
  activeTasks: number | null;
  openedTasks: number | null;
  closedTasks: number | null;
  // From the project's git checkout; null when it has none.
  /** Branches whose newest commit falls in the window. */
  activeBranches: number | null;
  /** Distinct branch names, local and remote-tracking. */
  totalBranches: number | null;
  /** Commits in the window, merges excluded. */
  commits?: number | null;
  /** Distinct commit authors in the window. */
  contributors?: number | null;
  /** The newest commit on any branch. */
  lastCommitAt?: Date | null;
  /** Opaque id of the git repository measured; projects sharing one have the same id. */
  repository?: string | null;
  // From the project's teams and people.
  totalTeams: number | null;
  totalEngineers: number | null;
}

/** What `ReactorProjectMetrics` measures: the named projects, teams' projects and business units' projects. */
export interface ReactorProjectMetricsQuery {
  projectIds?: string[] | null;
  teamIds?: string[] | null;
  businessUnitIds?: string[] | null;
  startDate?: Date | string | null;
  endDate?: Date | string | null;
  /** Accepted for compatibility; the GraphQL selection decides which fields are returned. */
  metrics?: string[] | null;
}


export interface IReactorProject extends Reactory.IComponentFqnDefinition {
  id?: number | string;
  graphRootId?: number;
  client?: Reactory.Models.TReactoryClient; // ReactoryClient
  organization?: Partial<Reactory.Models.IOrganization> | Partial<Reactory.Models.IOrganizationDocument>; // ReactoryOrganization
  businessUnit?: Partial<Reactory.Models.TBusinessUnit>; // BusinessUnit
  fqn: string;
  name: string;
  nameSpace: string;
  version: string;
  repoPath?: string;
  repoUrl?: string;
  /** External source spec for registered (non-filesystem) sources. */
  source?: IReactorProjectSourceSpec;
  projectTypes: KnownReactorProjectTypes[];  
  lastSync?: Date;
  indexingJobId?: string;
  description?: string;
  tasksUrl?: string;
  primaryDocumentation: ReactorProjectDocumentation;
  secondaryDocumentation?: ReactorProjectDocumentation[];
  primarySlackChannel?: ReactorSlackChannel;
  secondarySlackChannels?: ReactorSlackChannel[];
  dependencies?: IReactorProject[];
  dependents?: IReactorProject[];
  pathSpecs?: IReactorProjectPathSpec[];
  files?: IReactorProjectFileSpec[];
  activeDeployment?: ReactorProjectDeployment; // ReactorProjectDeployment
  deployments?: ReactorProjectDeployment[]; // ReactorProjectDeployments[]
  dashboards?: ReactorProjectDashboard[]; // ReactorProjectDashboard[]
  processors: IProjectProcessorConfig[]; // ProjectProcessors[]  
  owner?: Reactory.Models.TUser; // User
  ownerTeam?: Reactory.Models.ITeam | Reactory.Models.ITeamDocument; // Team
  teams?: Reactory.Models.ITeam[] | Reactory.Models.ITeamDocument[]; // Team[]
  engineers?: Reactory.Models.TUser[]; // User[]
  activeBranch?: string;
  mainBranch?: string;
  branches?: string[];
  tags?: string[];
  publishedPackages?: string[];
  created?: Date;
  updated?: Date;
  errors?: any[]; // ReactorProjectError[]
  notes?: ReactorProjectNote[]; // ReactorProjectNotes[]
  security?: any; // ReactorProjectSecurity
  projectStatus?: ReactorProjectStatus; // Status of the project
  processingHistory?: ReactorProjectProcessingEntry[]; // Processing status of the project
  [key: string]: any; // Allows for additional properties to be added dynamically
}

export interface PagedFilter {
  search?: string
  ownerTeam?: string
  owner?: string
  system?: string
  businessUnit?: string
  status?: string
  comparitor?: Partial<IReactorProject>
  paging?: PagingRequest
}

export type PageReactorProjectResult = {
  projects: Partial<IReactorProject>[]
  paging: PagingResult
}

export interface ReactorNodeAttributes extends Reactory.IKeyValuePair<string, any> { 
  id: number
}

export interface AttributeProvider extends Reactory.Service.IReactoryService {
  getAttributes(node: ReactorNode): Promise<ReactorNodeAttributes[]>
}

export interface ProjectSynchronizer extends Reactory.Service.IReactoryService { 
  /**
   * The sync method is used to synchronize the project with the 
   * reactory data store. This is used to keep the project up to data.
   * 
   * The sync process will also run the the search indexing process
   * @param project 
   */
  sync(project: IReactorProject): Promise<IReactorProject>;
  
  /**
   * Used to index the project and make the content searchable.
   * @param project 
   */
  index(project: IReactorProject): Promise<IReactorProject>;
}


export interface ReactorProjectService extends Reactory.Service.IReactoryService, ProjectSynchronizer, AttributeProvider { 
  /**
   * Returns a list of all the projects that are available for the user.
   * @param filter 
   */
  getProjects(filter?: Partial<PagedFilter>, scope?: Record<string, any> | null): Promise<PageReactorProjectResult>;

  /**
   * Returns a project by id or path
   * @param idOrPath 
   */
  getProject(idOrPath: string, scope?: Record<string, any> | null): Promise<Partial<IReactorProject>>;

  /** The ids of every project in `scope` (as for `getProjects`). */
  getProjectIds(scope?: Record<string, any> | null): Promise<string[]>;

  /** Figures over every project in `scope`, for the projects home page. */
  getProjectsSummary(scope?: Record<string, any> | null): Promise<{
    activeProjects: number;
    archivedProjects: number;
    openPullRequests: number | null;
    closedPullRequests: number | null;
    activeIncidents: number | null;
    incidentFreeDays: number | null;
  }>;

  /**
   * Returns a project by its deterministic graph root node ID
   * @param id 
   */
  getProjectByGraphRootId(id: number): Promise<Partial<IReactorProject>>;

  /**
   * Creates a new project
   * @param project 
   */
  createProject(project: Partial<IReactorProject>): Promise<Partial<IReactorProject>>;

  /**
   * Updates an existing project
   * @param idOrPath 
   * @param updates 
   */
  updateProject(idOrPath: string, updates: Partial<IReactorProject>): Promise<Partial<IReactorProject>>;

  /**
   * Deletes a project by id or path
   * @param idOrPath 
   */
  deleteProject(idOrPath: string): Promise<boolean>;

  /**
   * Catalogs a project
   * @param projectSpec 
   */
  catalogProject(projectSpec: Partial<IReactorProject>, options?: any): Promise<Partial<IReactorProject>>;

  /**
   * Indexes a project for search
   * @param params
   */
  indexProjectSearch(params: { projectId?: string; repoPath?: string; id?: string }): Promise<any>;

  /**
   * Spawns the CatalogProjectFolder workflow
   * @param params
   */
  spawnCatalogWorkflow(params: {
    folder?: string;
    projectId?: string;
    repoPath?: string;
    repoUrl?: string;
    name?: string;
    nameSpace?: string;
    version?: string;
    chatSessionId?: string;
  }): Promise<any>;

  /**
   * Returns a project for the specified catalog node
   * @param node 
   */
  getProjectForCatalogNode(node: Partial<ReactorNode>): Promise<Partial<IReactorProject>>;

  /**
   * Detects the project type based on the project specification.
   * @param project 
   */
  detectProjectTypes(project: Partial<IReactorProject>): Promise<KnownReactorProjectTypes[]>;

  /**
   * 
   * @param project 
   */
  detectProjectProcessors(project: Partial<IReactorProject>): Promise<IProjectProcessorConfig[]>;

  /**
   * Returns the primary documentation for the project.
   * @param project 
   */
  getPrimaryDocumentation(project: Partial<IReactorProject>): Promise<ReactorProjectDocumentation>;

  /**
   * Returns the secondary documentation for the project.
   * @param project 
   */
  getAdditionalDocumentation(project: Partial<IReactorProject>): Promise<ReactorProjectDocumentation[]>;

  /**
   * Returns the repo url for the project.
   * @param project 
   */
  getRepoUrl(project: Partial<IReactorProject>): string;

  /**
   * Where the project's source can be browsed, or null when that is not known.
   * @param project
   */
  resolveRepoUrl(project: Partial<IReactorProject>): Promise<string | null>;

  /**
   * Metrics for the project over a window: `endDate` (default now) back to
   * `startDate` (default 30 days earlier). One row, or one for each UTC day
   * with `interval` DAY. No project, no rows.
   */
  getProjectMetrics(
    project: Partial<IReactorProject>,
    startDate?: Date,
    endDate?: Date,
    interval?: 'WINDOW' | 'DAY' | null
  ): Promise<IReactorProjectMetrics[]>;

  /**
   * Metrics for every project named by id, team or business unit, within
   * `scope` (as for `getProjects`). One row per project, with its `projectId`.
   */
  getMetricsForProjects(
    query: ReactorProjectMetricsQuery,
    scope?: Record<string, any> | null
  ): Promise<IReactorProjectMetrics[]>;

  /**
   * Enqueues an asynchronous catalog job for a project.
   */
  enqueueCatalog(
    projectId: string,
    opts?: { forceFull?: boolean; runId?: string }
  ): Promise<{ jobId: string; message?: string }>;

  /**
   * Returns the status of an asynchronous catalog job.
   */
  getCatalogJobStatus(jobId: string): Promise<ReactorCatalogJobStatus | null>;

  /**
   * Links external dependency nodes to publisher project root nodes for matched package names.
   */
  linkExternalProjects(projectId?: string): Promise<{ createdLinks: number;
  /** Cross-domain ticket linking: resource URLs + tasksUrl → Jira nodes (Providers Session 04). */
  linkTicketMentions?(projectId?: string): Promise<{ createdLinks: number; resourcesScanned: number; projectsLinked: number }>; totalExternals: number }>;

  /**
   * Returns an index mapping published package names to project metadata.
   */
  getPublishedPackagesIndex(): Promise<Map<string, { projectId: string; graphRootId: number; name: string; fqn: string }>>;

}

export interface ISystemGraphManager extends Reactory.Service.IReactoryDefaultService {

  /**
   * Returns a node using the id
   * @param id 
   * @param key - a concatenated key that provides the node tree path i.e. "1|2|3"
   */
  getNode(id: number, key?: string): Promise<ReactorNode>;
  /**
   * Returns a list of all the projects that are available for the user.
   */
  getProjects(filter?: Partial<PagedFilter>): Promise<PageReactorProjectResult>;
  
  /**
   * Get a project by path
   * @param path 
   */
  getProject(path: string): Promise<Partial<IReactorProject>>;

  /**
   * The project's root node in the system graph (the catalog node an
   * explorer opens). `index` carries the deterministic numeric node id.
   */
  getProjectNode(project: Partial<IReactorProject>): Promise<ReactorDataNode<Partial<IReactorProject>>>;
  
  /**
   * 
   * @param projectSpec 
   */
  catalogProject(projectSpec: Partial<IReactorProject>): Promise<Reactory.Models.ISearchable[]>;
  /**
   * Returns the root catalog nodes
   */
  getCatalogNodes(paging?: { page?: number; pageSize?: number }): Promise<ReactorNode[]>;
  /**
   * 
   * @param id 
   */
  getCatalogNode(id: number): Promise<ReactorNode>;
  /**
   * Populates the children of the specified nodes.
   * @param parents 
   */
  getChildren(parents: ReactorNode[]): Promise<ReactorNode[]>;

  /**
   * Populates the children of the specified nodes.
   * @param parents 
   */
  getCategoryNodes(): Promise<ReactorNodeCategory[]>;
  
  /**
   * Returns a project for the specified catalog node
   * @param node 
   */
  getProjectForCatalogNode(node: Partial<ReactorNode>): Promise<Partial<IReactorProject>>;
  /**
   * 
   * @param sources 
   * @param types 
   * @param targets 
   */
  getLinks(sources: ReactorNode[], types: string[], targets: ReactorNode[]): Promise<ReactorNodeLink[]>;

  /**
   * Batch node resolution by deterministic id. Falls back to the lazy tree
   * cache and finally a minimal placeholder for unknown ids.
   */
  getNodes(ids: number[]): Promise<Partial<ReactorNode>[]>;

  /**
   * Direction-aware, bounded edge lookup for a set of nodes. Preferred over
   * getLinks for new callers — always applies a result limit.
   */
  getNodeLinks(
    nodeIds: number[],
    opts?: {
      direction?: 'in' | 'out' | 'both';
      types?: string[];
      limit?: number;
      projectId?: string;
    }
  ): Promise<ReactorNodeLink[]>;

  /**
   * Bounded BFS neighbourhood traversal from a root node over the persisted
   * graph, with optional CONTAINS synthesis and lazy fs materialization.
   */
  getSubgraph(rootId: number, opts?: ReactorSubgraphOptions): Promise<ReactorSubgraph>;

  /**
   * Search nodes by term — project search-index backed when scoped with
   * nameSpace + name, otherwise regex over the persisted graph.
   */
  searchNodes(
    term: string,
    opts?: { nameSpace?: string; name?: string; limit?: number }
  ): Promise<Partial<ReactorNode>[]>;

  /**
   * Bounded shortest-path search between two nodes over persisted edges.
   */
  findPath(
    sourceId: number,
    targetId: number,
    opts?: { maxDepth?: number; linkTypes?: string[]; direction?: 'out' | 'both' }
  ): Promise<{ found: boolean; nodeIds: number[]; links: ReactorNodeLink[] }>;

  /**
   * Creates a link between two nodes
   * @param source
   * @param type
   * @param target
   */
  createLink(source: ReactorNode, type: string, target: ReactorNode): Promise<ReactorNodeLink>;

  /**
   * Updates a link
   * @param link 
   */
  updateLink(link: ReactorNodeLink): Promise<ReactorNodeLink>;

  /**
   * Deletes a link
   * @param link 
   */
  deleteLink(link: ReactorNodeLink): Promise<ReactorNodeLink>;

  /**
   * Find nodes by node types with an optional result limit.
   */
  findNodesByType(types: string[], limit?: number): Promise<Partial<ReactorNode>[]>;

  /**
   * Find nodes by category ids with an optional result limit.
   */
  findNodesByCategory(categoryIds: number[], limit?: number): Promise<Partial<ReactorNode>[]>;

  /**
   * Paged edge lookup filtered by sources, targets, types, or projectId.
   */
  findLinks(options?: {
    sources?: number[];
    targets?: number[];
    types?: string[];
    projectId?: string;
    paging?: PagingRequest;
  }): Promise<{ links: ReactorNodeLink[]; paging: PagingResult }>;

  /**
   * Updates node fields, persists changes, and invalidates ephemeral cache.
   */
  updateNode(id: number, patch: Partial<ReactorNode>): Promise<Partial<ReactorNode>>;

  /**
   * Enqueues an asynchronous catalog job for a project.
   */
  enqueueCatalog(
    projectId: string,
    opts?: { forceFull?: boolean; runId?: string }
  ): Promise<{ jobId: string; message?: string }>;

  /**
   * Returns the status of an asynchronous catalog job.
   */
  getCatalogJobStatus(jobId: string): Promise<ReactorCatalogJobStatus | null>;

}

export interface IProjectNodeProvider {
  getProjectNode(project: Partial<IReactorProject>): Promise<Partial<ReactorDataNode<Partial<IReactorProject>>>>;
  /**
   * Returns children for a given node id
   * @param node 
   * @param treeKey 
   */
  getChildrenForNode(node: Partial<ReactorNode>,treeKey: string, filter: string, paging: PagingRequest): Promise<ReactorDataNode<any>[]>;
}


export interface ProcessOptions {
  runId?: string;
  skipGc?: boolean;
  forceFull?: boolean;
  linkDocMentions?: boolean;
  /** Link ticket-key mentions in documents to registered Jira ticket nodes (default true). */
  linkTicketMentions?: boolean;
}

/**
 * Structured metrics recorded during a graph processing run.
 */
export interface GraphProcessMetrics {
  projectId: string;
  projectFqn: string;
  runId: string;
  filesDiscovered: number;
  filesAnalysed: number;
  filesSkipped: number;
  foldersCreated: number;
  nodesUpserted: number;
  edgesUpserted: number;
  nodesGcDeleted?: number;
  edgesGcDeleted?: number;
  durationMs: number;
  errors: number;
  byLanguage?: Record<string, number>;
  /** External source identity, when the run came from an external provider. */
  sourceScheme?: string;
  /** External source instance key (site host, connectionId). */
  sourceKey?: string;
}

export interface IProjectProcessor extends ProjectSynchronizer, AttributeProvider, IProjectNodeProvider { 
  getFileSpecs(project: Partial<IReactorProject>): Partial<IReactorProjectFileSpec>[];
  setFileSpecs(project: Partial<IReactorProject>, specs: Partial<IReactorProjectFileSpec>[]): Promise<Partial<IReactorProject>>;
  /**
   * Processes the project: discovers files, builds/persists nodes and writes
   * searchables to the search index. Returns the (possibly enriched) project.
   * May run asynchronously.
   * @param project
   * @param options
   */
  process(project: Partial<IReactorProject>, options?: ProcessOptions): Partial<IReactorProject> | Promise<Partial<IReactorProject>>;
  /**
   * Returns true if the processor supports the project type.
   * @param project 
   */
  supportsProject(project: Partial<IReactorProject>): boolean;
  /**
   * If the processor supports the project type then it will return the project data
   * that is specific to the processor.
   * @param project 
   */
  getProjectData(project: Partial<IReactorProject>): Promise<Partial<IReactorProject>>;
  /**
   * Returns the project type for the given project.
   * The project type is a known reactor project type.
   * @param project 
   */
  getProjectTypes(project: Partial<IReactorProject>): KnownReactorProjectTypes[];  
}

/**
 * Provider abstraction service interface.
 * Handles provider registry, model discovery, and adapter management.
 */
export interface IReactorProviderService extends Reactory.Service.IReactoryService {
  /**
   * Get all registered providers
   */
  getProviders(): Promise<any[]>;

  /**
   * Get a specific provider by ID
   */
  getProvider(providerId: string): Promise<any>;

  /**
   * Register a new provider
   */
  registerProvider(providerConfig: any): Promise<any>;

  /**
   * Update provider status
   */
  updateProviderStatus(providerId: string, status: any): Promise<any>;

  /**
   * Get adapter for provider
   */
  getAdapter(providerId: string): Promise<any>;
  /** Which service handles a provider's chats (its type when that type has a dedicated service, else its id). */
  resolveServiceType?(providerId: string): Promise<string>;

  /**
   * Whether the given provider/model can honour a structured-output request.
   * Unwired providers return false; wired providers default to supported unless
   * the model's registry capabilities opt out with `no-structured-output`.
   */
  modelSupportsStructuredOutput(providerId: string, modelId?: string): Promise<boolean>;

  /**
   * Get compatible models for a persona based on its capabilities.
   */
  getModelsForPersona(personaCapabilities?: string[]): Promise<{ provider: any; model: any }[]>;
  /** The providers and models the current user may use: enabled, and within their roles. */
  getUsableProviders(): Promise<any[]>;
  /** Throws a `ProviderAccessError` when the current user may not use the provider. */
  assertProviderAccess(providerId: string): Promise<void>;
  /** Throws a `ProviderAccessError` when the current user may not use the model. */
  assertModelAccess(providerId: string, modelId?: string | null): Promise<void>;
  /** Every role that limits a provider or model. */
  getAccessRoles(): Promise<string[]>;

  /**
   * Returns the authentication status for each provider for the current user,
   * including a non-secret echo (endpoint, organization, maskedKeyHint) for
   * providers the user has configured. Computed server-side via
   * redactCredentials(decrypt(...)) so the raw key never reaches the client.
   */
  getUserProviderAuth(): Promise<ReactorProviderAuthStatus[]>;

  /** Whether the current user may keep their own key (the AI_ALLOW_PROVIDER_USER_KEY role). */
  canStoreUserProviderKey(): boolean;

  /** The app-wide credential status of a provider: no secret values. ADMIN only. */
  getAppProviderAuth(providerId: string): Promise<ReactorProviderAuthStatus>;

  /** Removes the app-wide credentials of a provider. ADMIN only. */
  removeAppProviderAuth(providerId: string): Promise<boolean>;

  /**
   * Saves provider authentication credentials for the current user.
   * Encrypts sensitive values via encryptCredentials before persisting to
   * user.authentications[ai-provider:<id>]. When setAsAccountDefault is true,
   * clears isDefault on every other ai-provider:* auth the user holds so only
   * one provider is flagged as the user default at a time. When setAsAppDefault
   * is true (ADMIN only), updates partner.auth_config.
   */
  saveProviderAuth(input: {
    providerId: string;
    credentials: Record<string, any>;
    setAsAccountDefault?: boolean;
    setAsAppDefault?: boolean;
  }): Promise<ReactorProviderAuthStatus>;

  /**
   * Removes provider authentication credentials for the current user.
   * For an OAUTH_DEVICE provider this is a sign-out (revoke + remove).
   */
  removeProviderAuth(providerId: string): Promise<boolean>;

  /**
   * Starts an OAuth device sign-in (RFC 8628) for the current user. The device
   * code stays on the server.
   */
  startProviderSignIn(providerId: string): Promise<ReactorProviderSignInChallenge>;

  /**
   * Polls a pending device sign-in once; enforces the minimum interval.
   */
  pollProviderSignIn(providerId: string): Promise<ReactorProviderSignInResult>;

  /**
   * Revokes the stored refresh token (best effort) and removes the user's sign-in.
   */
  signOutProvider(providerId: string): Promise<boolean>;

  /**
   * Resolves provider credentials using priority:
   * sessionOverride > User > App > Persona config > Environment.
   * The sessionOverride is a per-request credential set supplied by the client
   * (e.g. for a single chat session); it is never persisted.
   */
  resolveProviderCredentials(
    providerId: string,
    personaConfig?: Record<string, any>,
    sessionOverride?: Record<string, any>
  ): Promise<{
    apiKey?: string;
    endpoint?: string;
    organization?: string;
    deploymentName?: string;
    apiVersion?: string;
    /** Optional async key source; see `IAIPersona.config.apiKeyProvider`. */
    apiKeyProvider?: ApiKeyProvider;
    source: string;
    [key: string]: any;
  }>;

  /**
   * Create a new AI provider entity
   */
  createProvider(input: any): Promise<any>;

  /**
   * Update an existing AI provider entity
   */
  updateProvider(providerId: string, input: any): Promise<any>;

  /**
   * Delete an AI provider entity and its models
   */
  deleteProvider(providerId: string): Promise<boolean>;

  /**
   * Create a new AI model entity
   */
  createModel(input: any): Promise<any>;

  /**
   * Update an existing AI model entity
   */
  updateModel(modelId: string, input: any): Promise<any>;

  /**
   * Delete an AI model entity
   */
  /**
   * Delete an AI model entity and its models
   */
  deleteModel(modelId: string): Promise<boolean>;

  /**
   * Test connection and credentials for an AI provider
   */
  testProviderConnection(
    providerId: string,
    testModelId?: string
  ): Promise<{ success: boolean; latencyMs: number; message: string; details?: any }>;

  /**
   * Re-sync baseline providers from providers.yaml into PostgreSQL
   */
  syncFromYaml(overwrite?: boolean): Promise<{ providersCount: number; modelsCount: number }>;

  /**
   * Resolve the context-window limit, in tokens, for a model.
   *
   * The provider registry is the single source of truth for model limits: it is
   * built from the module `providers.yaml`, the user registry
   * (`~/.reactor/providers.yaml`) and the Postgres provider entities, all merged by
   * {@link getProviders}. Personas no longer carry a limit — `IAIPersona.maxTokens`
   * is deprecated — so this is the only place a context limit is derived.
   *
   * The resolution is **scoped to one provider**: the conversation's. A model id
   * that exists under some *other* provider must not lend that provider's limit to a
   * conversation being served elsewhere. If the model is not found under the given
   * provider, the answer is not authoritative (§D1/D2 in the design note).
   *
   * `contextLength` is optional per model, so the caller is told *how* the value was
   * obtained rather than being handed a bare number that it cannot interpret.
   */
  resolveModelContextLength(
    modelId?: string,
    providerId?: string
  ): Promise<IModelContextLengthResolution>;
}

/**
 * How a model's context-window limit was obtained.
 *
 * - `model-declared`   — the registry declares `contextLength` for this model under
 *                        this provider. The only authoritative answer.
 * - `configured-default` — the model declares nothing; the operator's
 *                        `REACTORY_DEFAULT_CONTEXT_LENGTH` was used.
 * - `builtin-default`  — the model declares nothing and no default was configured;
 *                        the platform last resort was used. Invented, not measured.
 * - `unresolved`       — nothing was invented (`value` is null).
 */
export type TModelContextLengthSource =
  | "model-declared"
  | "configured-default"
  | "builtin-default"
  | "unresolved";

export interface IModelContextLengthResolution {
  /** The limit in tokens, or null when nothing could be resolved. */
  value: number | null;
  /** How the value was obtained. */
  source: TModelContextLengthSource;
  /**
   * True only for `model-declared`. Callers persisting a backend limit must never
   * let a non-authoritative answer **shrink** an existing budget: a lookup miss is
   * not evidence that the model's window got smaller.
   */
  authoritative: boolean;
  /** The provider the resolution was scoped to (null when none was supplied). */
  providerId: string | null;
  /** The model that was asked about. */
  modelId: string | null;
}

/**
 * Auth status for a provider, including a non-secret echo for client pre-fill.
 */
export interface ReactorProviderAuthStatus {
  provider: string;
  /** For OAUTH_DEVICE, the same as `signedIn`. Always true for AWS_SIGV4 (server credentials). */
  configured: boolean;
  isDefault: boolean;
  isAppDefault: boolean;
  source?: string;
  endpoint?: string;
  organization?: string;
  maskedKeyHint?: string;
  /** `API_KEY` | `OAUTH_DEVICE` | `NONE` | `AWS_SIGV4`. */
  authMethod: "API_KEY" | "OAUTH_DEVICE" | "NONE" | "AWS_SIGV4";
  /** Names of secret credential fields that have a stored value. Never the values. */
  storedSecretFields: string[];
  /** Stored non-secret credential values by field name. Never secrets. */
  fieldValues?: Record<string, unknown> | null;
  /** OAUTH_DEVICE: a refresh token is stored for this user. */
  signedIn: boolean;
  /** OAUTH_DEVICE: email or subject from the token, for display. */
  signedInAs?: string | null;
  /** OAUTH_DEVICE: when the stored sign-in ends, if the IdP said. */
  sessionExpiresAt?: Date | null;
  /**
   * A sign-in can be started (`startProviderSignIn`): always for OAUTH_DEVICE, and for an
   * AWS_SIGV4 provider whose profile uses AWS SSO. For AWS_SIGV4, `signedIn` then says
   * whether the server holds a usable SSO sign-in.
   */
  signInSupported: boolean;
}

/** A started device sign-in (`ReactorProviderSignInChallenge`). Never carries the device code. */
export interface ReactorProviderSignInChallenge {
  providerId: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresAt: Date;
  intervalSeconds: number;
}

/** One poll of a device sign-in (`ReactorProviderSignInResult`). */
export interface ReactorProviderSignInResult {
  state: "PENDING" | "SLOW_DOWN" | "COMPLETE" | "EXPIRED" | "DENIED" | "ERROR";
  /** Written for end users. */
  message?: string;
  /** Present when COMPLETE. */
  auth?: ReactorProviderAuthStatus;
}

/**
 * Capability service interface.
 * Handles capability discovery, routing, and negotiation.
 */
export interface IReactorCapabilityService extends Reactory.Service.IReactoryService {
  /**
   * Get all capabilities
   */
  getCapabilities(): Promise<any[]>;

  /**
   * Get providers supporting a specific capability
   */
  getProvidersForCapability(capabilityId: string): Promise<any[]>;

  /**
   * Route a request to the appropriate provider based on capabilities
   */
  routeRequest(request: any, routingConfig: any): Promise<any>;
}


/**
 * Generic AI Provider Service interface.
 * Defines a provider-agnostic contract for AI services.
 */
export interface IAIProviderService extends Reactory.Service.IReactoryService {
  initialize(chatSessionId: string, persona: IAIPersona, languageSnapshot?: ResponseLanguageState): Promise<void>;

  // Fine Tuning API Methods
  createFineTuningJob(params: CreateAIFineTuningJobParams): Promise<AIFineTuningJob>;
  listFineTuningJobs(params?: Record<string, any>): Promise<AIFineTuningJob[]>;
  getFineTuningJob(jobId: string): Promise<AIFineTuningJob>;
  cancelFineTuningJob(jobId: string): Promise<AIFineTuningJob>;
  listFineTuningEvents(jobId: string): Promise<AIFineTuningEvent[]>;

  // File Management
  listFiles(): Promise<AIFile[]>;
  uploadFile(filename: string, purpose: string): Promise<AIFile>;
  deleteFile(fileId: string): Promise<AIFile>;
  getFile(fileId: string): Promise<AIFile>;
  getFileContents(fileId: string): Promise<string>;

  // Image Generation
  generateImage(params: AIImageGenerationParams): Promise<AIListResponse<AIImage>>;
  extendImage(params: AIImageGenerationParams): Promise<AIListResponse<AIImage>>;

  // Model Management
  listModels(): Promise<AIListResponse<AIModel>>;

  // Chat
  chat(params: AIChatParams): Promise<AIChatCompletion>;
  chatAudio(params: AIAudioChatParams): Promise<AIChatCompletion>;
  speech2Text(audio: string | Buffer[]): Promise<string>;
}

/**
 * Extended AI Provider Service interface with streaming capabilities.
 * Defines streaming methods for real-time AI interactions.
 */
export interface IAIStreamingProviderService extends IAIProviderService {
  // Streaming Chat Methods
  chatStream(params: AIChatParams): AsyncIterable<AIStreamingEvent>;
  chatAudioStream(params: AIAudioChatParams): AsyncIterable<AIStreamingEvent>;
  
  // Provider-specific streaming capabilities
  getStreamingCapabilities(): Promise<AIStreamingCapabilities>;
}

/**
 * Streaming capabilities supported by an AI provider
 */
export interface AIStreamingCapabilities {
  /** Whether the provider supports token-by-token streaming */
  supportsTokenStreaming: boolean;
  /** Whether the provider supports tool execution streaming */
  supportsToolStreaming: boolean;
  /** Whether the provider supports function calling during streaming */
  supportsFunctionStreaming: boolean;
  /** Maximum concurrent streaming sessions */
  maxConcurrentStreams?: number;
  /** Supported streaming formats */
  supportedFormats: ('json' | 'text' | 'sse')[];
}

/**
 * Streaming event types from AI providers
 */
export type AIStreamingEventType = 
  | 'token' 
  | 'tool_call' 
  | 'function_call' 
  | 'error' 
  | 'complete'
  | 'metadata';

/**
 * Base streaming event structure
 */
export interface AIStreamingEvent {
  /** Type of streaming event */
  type: AIStreamingEventType;
  /** Event timestamp */
  timestamp: Date;
  /** Optional session identifier */
  sessionId?: string;
  /** Event data payload */
  data: any;
}

/**
 * Token streaming event data
 */
export interface AITokenStreamingData {
  /** Token content */
  content: string;
  /** Token delta (incremental change) */
  delta: string;
  /** Position in the response */
  position: number;
  /** Whether this is the final token */
  isComplete: boolean;
  /** Optional token metadata */
  metadata?: {
    logprobs?: number;
    finish_reason?: string;
  };
}

/**
 * Tool call streaming event data
 */
export interface AIToolCallStreamingData {
  /** Tool call identifier */
  id: string;
  /** Tool/function name */
  name: string;
  /** Tool arguments (may be partial during streaming) */
  arguments: string;
  /** Whether the tool call is complete */
  isComplete: boolean;
  /** Tool execution result (if available) */
  result?: any;
}

/**
 * Error streaming event data
 */
export interface AIErrorStreamingData {
  /** Error code */
  code: string;
  /** Error message */
  message: string;
  /** Optional error details */
  details?: any;
}

/**
 * Completion streaming event data
 */
export interface AICompletionStreamingData {
  /** Complete response content */
  content: string;
  /** Completion metadata */
  metadata: {
    totalTokens: number;
    promptTokens: number;
    completionTokens: number;
    finishReason: string;
    model: string;
  };
}

export default IOpenAIService;

