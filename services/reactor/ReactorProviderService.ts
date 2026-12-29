import { normalizePromptCaching } from './promptCache';
import { validateThinkingSupport, validateThinkingAdapter } from './thinking';
import { applyThinkingProfile } from '../../ai/providers/thinking-profiles';
import { thinkingTypeFor } from './providers/openaiEndpoints';
import Reactory from "@reactorynet/reactory-core";
import { service } from "@reactory/server-core/application/decorators/service";
import { IReactorProviderService, ReactorProviderAuthStatus, IModelContextLengthResolution, type ApiKeyProvider } from "../../types/service.types";
import { loadProviders, ProviderConfig, ProviderModelConfig, getCompatibleModels, findModelById, findMissingContextLengths } from "../../ai/providers/provider-loader";
import {
  CredentialKeyMissingError,
  decryptCredentials,
  encryptCredentials,
} from "../../utils/credential-encryption";
import { ReactorPostgresDataSource, ReactoryAiProvider, ReactoryAiModel, seedAiProviders } from "../../models";
import {
  AI_ALLOW_PROVIDER_USER_KEY_ROLE,
  deriveCredentialFields,
  isSecretCredentialField,
  normalizeAuthMethod,
  normalizeAwsConfig,
  normalizeCredentialEnvVars,
  normalizeOAuthConfig,
  resolveProviderAuthSettings,
  type ProviderAuthMethod,
} from "../../ai/providers/provider-auth";
import {
  createAccessTokenProvider,
  pollDeviceSignIn,
  ProviderSignInError,
  readStoredSignIn,
  signOutDeviceSignIn,
  startDeviceSignIn,
  type AuthenticationOwner,
  type DeviceAuthProvider,
  type ProviderSignInChallenge,
  type ProviderSignInState,
} from "./oauth/ProviderDeviceAuth";
import {
  pollAwsSsoSignIn,
  readAwsSsoTokenStatus,
  resolveAwsSsoSession,
  startAwsSsoSignIn,
  type AwsSsoSession,
} from "./providers/awsSso";
import { clearBedrockRuntimeClients } from "./providers/bedrockClient";
import {
  accessRolesOf,
  denyModel,
  denyProvider,
  normalizeAccessRoles,
  OPEN_ROLE,
  ProviderAccessError,
  usableProviders,
  type ProviderAccessDenial,
} from "./providerAccess";

const AUTH_KEY_PREFIX = "ai-provider:";

/** Pending AWS sign-ins are keyed apart from OAuth device sign-ins. */
const awsSignInKey = (userId: string, providerId: string): string => `aws:${userId}:${providerId}`;

/**
 * The platform's last-resort context window, used only when a model declares no
 * `contextLength` in the registry and no `REACTORY_DEFAULT_CONTEXT_LENGTH` is
 * configured.
 *
 * This lives here — not in the conversation service — because the provider registry
 * is the single owner of model limits. Every use of it is logged at WARN: an
 * invented limit is not a measurement, and a silent invention is exactly how a
 * conversation ended up capped at a number that matched no model.
 */
export const DEFAULT_CONTEXT_LENGTH = 200000;

/**
 * Operator override for the last resort, in tokens. Set only if the platform
 * default is wrong for a deployment; it does NOT override a model's declared limit.
 */
const CONFIGURED_CONTEXT_LENGTH_ENV = "REACTORY_DEFAULT_CONTEXT_LENGTH";

/**
 * The AI model table's primary key is a uuid, but the public GraphQL API
 * identifies a model by its *model key* (e.g. `claude-3-haiku-aws`) - the value
 * exposed as `ReactorModelDefinition.id`. Querying the uuid column with a model
 * key makes Postgres raise `invalid input syntax for type uuid`, so the id
 * lookup is only attempted when the value is genuinely a uuid.
 */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function looksLikeUuid(value: unknown): boolean {
  return typeof value === 'string' && UUID_PATTERN.test(value.trim());
}

/**
 * Resolves a ReactoryAiModel entity from either its uuid (internal callers) or
 * its model key (GraphQL callers). When `providerId` is supplied the key lookup
 * is scoped to that provider, matching the (providerId, modelKey) unique index.
 */
async function findModelEntity(
  modelRepo: any,
  modelId: string,
  providerId?: string
): Promise<ReactoryAiModel | null> {
  const lookupId = `${modelId ?? ''}`.trim();
  if (!lookupId) return null;

  if (looksLikeUuid(lookupId)) {
    const byId = await modelRepo.findOne({ where: { id: lookupId } });
    if (byId) return byId;
  }

  if (providerId) {
    return modelRepo.findOne({ where: { providerId, modelKey: lookupId } });
  }

  return modelRepo.findOne({ where: { modelKey: lookupId } });
}

export interface ResolvedCredentials {
  apiKey?: string;
  endpoint?: string;
  organization?: string;
  deploymentName?: string;
  apiVersion?: string;
  /**
   * Optional async key source for short-lived keys. When set, OpenAIService
   * hands it to the SDK as `apiKey`, so every request gets a current key
   * instead of the `apiKey` snapshot. No credential source sets it yet.
   */
  apiKeyProvider?: ApiKeyProvider;
  /** `aws`: an AWS_SIGV4 provider; the server's AWS credential chain signs requests, so nothing is returned. */
  source: "session" | "user" | "app" | "persona" | "environment" | "oauth" | "aws" | "none";
  [key: string]: any;
}

/** Keys an OAUTH_DEVICE sign-in stores; never credential fields of an API-key provider. */
const OAUTH_STORAGE_KEYS = new Set([
  "authMethod",
  "refreshToken",
  "accessToken",
  "accessTokenExpiresAt",
  "refreshExpiresAt",
  "signedInAs",
]);

/** Stored keys that are bookkeeping, not credentials. */
const NON_CREDENTIAL_KEYS = new Set(["isDefault", "authMethod"]);

function isBlank(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === "string" && value.trim() === "");
}

/** A stored `user.authentications` / `partner.auth_config` entry, loosely typed. */
interface StoredAuthEntry {
  provider?: string;
  enabled?: boolean;
  props?: Record<string, unknown> & { toObject?: () => Record<string, unknown> };
  properties?: Record<string, unknown> & { toObject?: () => Record<string, unknown> };
}

function plainProps(
  props: (Record<string, unknown> & { toObject?: () => Record<string, unknown> }) | undefined
): Record<string, unknown> | null {
  if (!props) return null;
  return typeof props.toObject === "function" ? props.toObject() : { ...props };
}

/** NUMERIC columns arrive as strings. A cache rate of 0 is a real price, so only NULL is absent. */
const optionalRate = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);

/**
 * Converts a database ReactoryAiProvider entity into a typed ProviderConfig.
 */
function entityToProviderConfig(entity: ReactoryAiProvider): ProviderConfig {
  const models: ProviderModelConfig[] = (entity.models || []).map((m) => ({
    id: m.modelKey,
    providerId: entity.id,
    name: m.name,
    version: m.version,
    capabilities: m.capabilities || [],
    contextLength: m.contextLength,
    costPerToken: m.costPerToken ? Number(m.costPerToken) : undefined,
    inputCostPerTokenUsdCents: m.inputCostPerTokenUsdCents ? Number(m.inputCostPerTokenUsdCents) : null,
    outputCostPerTokenUsdCents: m.outputCostPerTokenUsdCents ? Number(m.outputCostPerTokenUsdCents) : null,
    cacheHitCostPerTokenUsdCents: optionalRate(m.cacheHitCostPerTokenUsdCents),
    cacheMissCostPerTokenUsdCents: optionalRate(m.cacheMissCostPerTokenUsdCents),
    cacheWriteCostPerTokenUsdCents: optionalRate(m.cacheWriteCostPerTokenUsdCents),
    rpm: m.rpm,
    itpm: m.itpm,
    otpm: m.otpm,
    maxParallelRequests: m.maxParallelRequests,
    maxOutputTokens: m.maxOutputTokens,
    supportsStreaming: m.supportsStreaming,
    supportedTools: m.supportedTools,
    supportedMediaTypes: m.supportedMediaTypes,
    roles: m.roles || [],
    isEnabled: m.isEnabled,
    sortOrder: m.sortOrder,
    sampling: m.samplingConfig,
    thinking: m.thinkingConfig,
    promptCaching: normalizePromptCaching(m.promptCaching),
  }));

  return {
    id: entity.id,
    name: entity.name,
    description: entity.description,
    providerType: entity.providerType,
    endpointUrl: entity.endpointUrl,
    apiVersion: entity.apiVersion,
    isEnabled: entity.isEnabled,
    models,
    defaultModel: entity.defaultModelId,
    capabilities: entity.capabilities || [],
    credentialRequirements: entity.credentialRequirements || [],
    credentialEnvVars: entity.credentialEnvVars,
    authComponentFqn: entity.authComponentFqn,
    roles: entity.roles || ['USER'],
    rateLimits: entity.rateLimits,
    authMethod: normalizeAuthMethod(entity.authMethod),
    ...(entity.oauthConfig ? { oauth: normalizeOAuthConfig(entity.oauthConfig) } : {}),
    ...(entity.awsConfig ? { aws: normalizeAwsConfig(entity.awsConfig) } : {}),
    promptCaching: normalizePromptCaching(entity.promptCaching),
    status: {
      available: entity.status?.available ?? false,
      lastChecked: entity.status?.lastChecked ? new Date(entity.status.lastChecked) : new Date(),
      uptime: entity.status?.uptime ?? 99.9,
      responseTime: entity.status?.responseTime ?? 350,
      errorRate: entity.status?.errorRate ?? 0.1,
      quotaRemaining: entity.status?.quotaRemaining,
    },
  };
}

/** A provider's roles for storage; none means the default, which limits nothing. */
function providerRoles(roles: unknown): string[] {
  const cleaned = normalizeAccessRoles(roles);
  return cleaned.length > 0 ? cleaned : [OPEN_ROLE];
}

/** A model's roles for storage; `USER` alone adds no limit, so it is stored as none. */
function modelRoles(roles: unknown): string[] {
  return normalizeAccessRoles(roles).filter((role) => role !== OPEN_ROLE);
}

/**
 * Returns true if the override object contains at least one credential value.
 * Used to decide whether a per-request sessionOverride should take priority.
 */
function hasAnyCredential(override: Record<string, any>): boolean {
  return Object.values(override).some(
    (v) => v !== undefined && v !== null && v !== ""
  );
}

/**
 * Masks an API key for safe display, e.g. "sk-abcdef123456" -> "sk-…3456".
 * Returns undefined for empty input.
 */
function maskKey(key: string): string | undefined {
  if (!key || typeof key !== "string") return undefined;
  if (key.length <= 8) return "••••••••";
  const prefix = key.slice(0, key.indexOf("-") + 1 || 3);
  const tail = key.slice(-4);
  return `${prefix}…${tail}`;
}

/**
 * Service for managing AI provider integrations.
 * Provider and model metadata is loaded from ai/providers/providers.yaml.
 * Response adapters remain code-based since they contain behavioral logic.
 */
@service({
  id: "reactor.ReactorProviderService@1.0.0",
  name: "Reactor Provider Service",
  nameSpace: "reactor",
  description: "Service for managing AI provider integrations and abstractions",
  serviceType: "ai",
})
class ReactorProviderService implements IReactorProviderService {
  context: Reactory.Server.IReactoryContext;
  private providers: Map<string, ProviderConfig> = new Map();
  private adapters: Map<string, any> = new Map();
  private openaiCompatibleAdapterFactory?: (providerName: string, streamEndpoint: string) => unknown;
  private dbLoaded: boolean = false;
  private registryLoadedAt = 0;
  private static registryRevision = 0;
  private loadedRegistryRevision = -1;
  /**
   * The last read of the provider tables failed, so the registry in memory may be the YAML
   * one, which does not know who may use what. Access checks refuse until a read succeeds.
   */
  private registryReadFailed: boolean = false;
  private loadPromise: Promise<void> | null = null;

  constructor(props: Reactory.Service.IReactoryServiceProps, 
    context: Reactory.Server.IReactoryContext) {
    this.context = context;
    this.initialize();
  }

  private initialize() {
    // Initial bootstrap from YAML (synchronous fallback)
    try {
      const providerConfigs = loadProviders();
      for (const config of providerConfigs) {
        this.providers.set(config.id, this.withThinkingProfiles(config));
      }
    } catch (err) {
      console.error('[ReactorProviderService] Failed to load providers.yaml:', (err as Error)?.message || err);
    }
    // Register response adapters for each provider type
    this.registerAdapters();

    // A model that consumes a context window but declares none will silently fall back
    // to an invented limit. Surface that at load time — it is a configuration gap, and
    // finding it here costs nothing, whereas discovering it from a refused tool call
    // costs an incident.
    this.reportMissingContextLengths(Array.from(this.providers.values()));

    // Async hydration from PostgreSQL if database is online
    this.ensureLoaded().catch((err) => {
      console.warn('[ReactorProviderService] Background DB hydration error:', err?.message || err);
    });
  }

  /**
   * Ensures provider definitions are hydrated from PostgreSQL when available.
   */
  private async ensureLoaded(force: boolean = false): Promise<void> {
    // One load at a time, including forced refreshes. Recheck revision after a
    // coalesced load if an administrator changed records while it was in flight.
    if (this.loadPromise) {
      await this.loadPromise;
      if (this.loadedRegistryRevision !== ReactorProviderService.registryRevision) return this.ensureLoaded(true);
      return;
    }
    if (this.dbLoaded && !force && this.loadedRegistryRevision === ReactorProviderService.registryRevision
      && Date.now() - this.registryLoadedAt < 5000) return;
    const revision = ReactorProviderService.registryRevision;

    this.loadPromise = (async () => {
      try {
        if (ReactorPostgresDataSource.isInitialized) {
          const providerRepo = ReactorPostgresDataSource.getRepository(ReactoryAiProvider);
          // Read paths must not seed the registry as a side effect. Seeding is an explicit admin/startup action.
          const entities = await providerRepo.find({
            relations: ['models'],
            order: { name: 'ASC' },
          });
          if (entities) {
            if (entities.length === 0) this.context?.warn?.('[ReactorProviderService] PostgreSQL provider registry is empty. Verify startup seeding completed or run the authorized provider sync; reads do not seed.');
            const newMap = new Map<string, ProviderConfig>();
            for (const entity of entities) {
              newMap.set(entity.id, this.withThinkingProfiles(entityToProviderConfig(entity)));
            }
            this.providers = newMap;
            this.dbLoaded = true;
            this.registryReadFailed = false;
            this.registryLoadedAt = Date.now();
            this.loadedRegistryRevision = revision;
            return;
          }
        }
      } catch (err) {
        this.context?.warn?.(
          `[ReactorProviderService] Could not load from PostgreSQL, maintaining in-memory cache: ${(err as Error)?.message}`
        );
        this.registryReadFailed = true;
      }

      // Fallback: if not loaded from DB, ensure YAML providers exist in memory
      if (this.providers.size === 0) {
        try {
          const yamlConfigs = loadProviders();
          for (const config of yamlConfigs) {
            this.providers.set(config.id, this.withThinkingProfiles(config));
          }
        } catch (yamlErr) {
          console.error('[ReactorProviderService] Failed to load providers.yaml:', yamlErr);
        }
      }
    })();

    try { await this.loadPromise; } finally { this.loadPromise = null; }
    this.loadedRegistryRevision = revision;
    if (revision !== ReactorProviderService.registryRevision) return this.ensureLoaded(true);
  }

  /**
   * Registers response adapters for each known provider type.
   * Adapters contain behavioral logic (response parsing) and remain code-based.
   */
  private registerAdapters() {
    // OpenAI-compatible adapter (works for openai, xai — both use choices[] format)
    const openaiCompatibleAdapter = (providerName: string, streamEndpoint: string) => ({
      adaptResponse: (response: any): any => {
        if (response === null) {
          return {
            __typename: "ReactorErrorResponse",
            code: "PROVIDER_ERROR",
            message: `No response from ${providerName}`,
            timestamp: new Date(),
            recoverable: false,
          };
        }

        if (response.error) {
          return {
            __typename: "ReactorErrorResponse",
            code: response.error.code || "PROVIDER_ERROR",
            message: response.error.message || `Unknown ${providerName} error`,
            timestamp: new Date(),
            recoverable: false,
          };
        }

        if (response.role && response.content) {
          return { __typename: "ReactorChatMessage", ...response };
        }

        if (response.choices && response.choices.length > 0) {
          const message = response.choices[0].message;
          return {
            __typename: "ReactorChatMessage",
            sessionId: response.sessionId,
            id: response.id,
            role: message.role,
            content: message.content,
            timestamp: new Date(),
            tool_calls: message.tool_calls || null,
          };
        }

        return null;
      },
      adaptStreamingResponse: (stream: any): any => ({
        __typename: "ReactorInitiateSSE",
        sessionId: stream.id || Math.random().toString(36).substring(2, 15),
        endpoint: streamEndpoint,
        token: stream.token,
        status: "ready",
        expiry: new Date(Date.now() + 3600 * 1000),
      }),
    });

    // Google adapter — handles Gemini response format
    const googleAdapter = {
      adaptResponse: (response: any): any => {
        if (response === null) {
          return {
            __typename: "ReactorErrorResponse",
            code: "PROVIDER_ERROR",
            message: "No response from Google",
            timestamp: new Date(),
            recoverable: false,
          };
        }

        if (response.error) {
          return {
            __typename: "ReactorErrorResponse",
            code: response.error.code || "PROVIDER_ERROR",
            message: response.error.message || "Unknown Google error",
            timestamp: new Date(),
            recoverable: false,
          };
        }

        if (response.__typename === "ReactorChatMessage") return response;

        if (response.role && response.content) {
          return { __typename: "ReactorChatMessage", ...response };
        }

        if (response.choices && response.choices.length > 0) {
          const message = response.choices[0].message;
          return {
            __typename: "ReactorChatMessage",
            sessionId: response.sessionId,
            id: response.id,
            role: message.role,
            content: message.content,
            timestamp: new Date(),
            tool_calls: message.tool_calls || null,
          };
        }

        return {
          __typename: "ReactorChatMessage",
          id: response?.id || Math.random().toString(36).substring(2, 15),
          role: "assistant",
          content: response?.text || response?.content,
          timestamp: new Date(),
          tool_calls: response?.tool_calls || null,
          tool_results: response?.tool_results || null,
        };
      },
      adaptStreamingResponse: (stream: any): any => ({
        __typename: "ReactorInitiateSSE",
        sessionId: stream.id || Math.random().toString(36).substring(2, 15),
        endpoint: "/api/reactor/stream/google",
        token: stream.token,
        status: "ready",
        expiry: new Date(Date.now() + 3600 * 1000),
      }),
    };

    // Anthropic adapter — handles content blocks
    const anthropicAdapter = {
      adaptResponse: (response: any): any => {
        if (response === null || response === undefined) {
          return {
            __typename: "ReactorErrorResponse",
            code: "PROVIDER_ERROR",
            message: "No response from Anthropic",
            timestamp: new Date(),
            recoverable: false,
          };
        }

        if (response.error) {
          return {
            __typename: "ReactorErrorResponse",
            code: response.error.type || "PROVIDER_ERROR",
            message: response.error.message || "Unknown Anthropic error",
            timestamp: new Date(),
            recoverable: false,
          };
        }

        // Already normalized by processAIResponse — pass it through untouched.
        // Re-wrapping it here rebuilt the object from scratch and dropped
        // sessionId (declared `String!` in the schema), along with thinking,
        // images, tool_results and tool_errors. It also returned null for an
        // assistant turn that only made tool calls (empty content), which the
        // union resolver cannot type. Both surfaced to the client as a GraphQL
        // error at the very end of the turn, after the response had already
        // been streamed and persisted. The openai/google adapters have had
        // these passthrough guards all along; this one did not.
        if (response.__typename === "ReactorChatMessage") return response;

        if (response.role && response.content) {
          return { __typename: "ReactorChatMessage", ...response };
        }

        if (response.content) {
          let combinedContent = "";
          if (Array.isArray(response.content)) {
            combinedContent = response.content
              .filter((block: any) => block.type === "text")
              .map((block: any) => block.text)
              .join("\n");
          } else {
            combinedContent = response.content;
          }

          return {
            __typename: "ReactorChatMessage",
            sessionId: response.sessionId,
            id: response.id || Math.random().toString(36).substring(2, 15),
            role: "assistant",
            content: combinedContent,
            thinking: response.thinking || response.reasoning || response.__reasoning || undefined,
            images: response.images || response.__images || undefined,
            timestamp: new Date(),
            tool_calls: response.tool_calls || null,
          };
        }

        // AIChatCompletion shape (buildCompletion output) — reached when the
        // provider response has not been through processAIResponse yet.
        if (response.choices && response.choices.length > 0) {
          const message = response.choices[0].message;
          return {
            __typename: "ReactorChatMessage",
            sessionId: response.sessionId,
            id: response.id,
            role: message.role,
            content: message.content,
            timestamp: new Date(),
            tool_calls: message.tool_calls || null,
          };
        }

        return null;
      },
      adaptStreamingResponse: (stream: any): any => ({
        __typename: "ReactorInitiateSSE",
        sessionId: stream.id || Math.random().toString(36).substring(2, 15),
        endpoint: "/api/reactor/stream/anthropic",
        token: stream.token,
        status: "ready",
        expiry: new Date(Date.now() + 3600 * 1000),
      }),
    };

    // Cohere adapter — handles text/generations format
    const cohereAdapter = {
      adaptResponse: (response: any): any => {
        if (response.error) {
          return {
            __typename: "ReactorErrorResponse",
            code: response.error.code || "PROVIDER_ERROR",
            message: response.error.message || "Unknown Cohere error",
            timestamp: new Date(),
            recoverable: false,
          };
        }

        if (response.text || response.generations) {
          const content =
            response.text ||
            (response.generations && response.generations[0]?.text) ||
            "";
          return {
            __typename: "ReactorChatMessage",
            id: response.id || Math.random().toString(36).substring(2, 15),
            role: "assistant",
            content,
            timestamp: new Date(),
            tool_calls: response.tool_calls || null,
          };
        }

        return null;
      },
      adaptStreamingResponse: (stream: any): any => ({
        __typename: "ReactorInitiateSSE",
        sessionId: stream.id || Math.random().toString(36).substring(2, 15),
        endpoint: "/api/reactor/stream/cohere",
        token: stream.token,
        status: "ready",
        expiry: new Date(Date.now() + 3600 * 1000),
      }),
    };

    this.openaiCompatibleAdapterFactory = openaiCompatibleAdapter;

    // Map provider IDs to their adapters
    this.adapters.set("openai", openaiCompatibleAdapter("OpenAI", "/api/reactor/stream"));
    this.adapters.set("xai", openaiCompatibleAdapter("xAI", "/api/reactor/stream/xai"));
    this.adapters.set("ollama", openaiCompatibleAdapter("Ollama", "/api/reactor/stream/ollama"));
    this.adapters.set("copilot", openaiCompatibleAdapter("GitHub Copilot", "/api/reactor/stream/copilot"));
    this.adapters.set("azure-openai", openaiCompatibleAdapter("Azure OpenAI", "/api/reactor/stream/azure-openai"));
    this.adapters.set("llamacpp", openaiCompatibleAdapter("llama.cpp", "/api/reactor/stream/llamacpp"));
    this.adapters.set("vllm", openaiCompatibleAdapter("vLLM", "/api/reactor/stream/vllm"));
    this.adapters.set("deepseek", openaiCompatibleAdapter("DeepSeek", "/api/reactor/stream/deepseek"));
    this.adapters.set("google", googleAdapter);
    // AWSBedrockService answers in the same choices[] shape as OpenAIService.
    this.adapters.set("bedrock", openaiCompatibleAdapter("Amazon Bedrock", "/api/reactor/stream/bedrock"));
    this.adapters.set("anthropic", anthropicAdapter);
    this.adapters.set("cohere", cohereAdapter);
  }

  /**
   * Returns compatible models for a persona based on its capabilities, from the
   * providers and models the current user may use.
   * If no persona capabilities are specified, returns all available models.
   */
  async getModelsForPersona(
    personaCapabilities?: string[]
  ): Promise<{ provider: ProviderConfig; model: ProviderModelConfig }[]> {
    const allProviders = await this.getUsableProviders();
    if (!personaCapabilities || personaCapabilities.length === 0) {
      // Return all models from all available providers
      const results: { provider: ProviderConfig; model: ProviderModelConfig }[] = [];
      for (const provider of allProviders) {
        if (!provider.status?.available) continue;
        for (const model of provider.models) {
          results.push({ provider, model });
        }
      }
      return results;
    }
    return getCompatibleModels(allProviders, personaCapabilities);
  }

  /** Refresh model capabilities after administrator edits; adapters must not use a YAML-only cache. */
  async getThinkingProvider(providerId: string): Promise<ProviderConfig | undefined> {
    await this.ensureLoaded();
    return this.findProvider(providerId);
  }

  async getProviders(): Promise<ProviderConfig[]> {
    await this.ensureLoaded();
    return Array.from(this.providers.values());
  }

  async getProvider(providerId: string): Promise<ProviderConfig | undefined> {
    await this.ensureLoaded();
    return this.findProvider(providerId);
  }

  /**
   * The providers and models the current user may use: enabled, and within their roles.
   * For anything a user picks from. `getProviders` is the whole registry, for routing,
   * pricing and administration.
   */
  async getUsableProviders(): Promise<ProviderConfig[]> {
    await this.ensureLoaded();
    if (this.registryReadFailed) return [];
    return usableProviders(this.context, Array.from(this.providers.values()));
  }

  /** The registry entry for an id in any letter case: conversations carry ids lowercased. */
  private findProvider(providerId: string): ProviderConfig | undefined {
    const id = `${providerId ?? ""}`.trim();
    const exact = this.providers.get(id) ?? this.providers.get(id.toLowerCase());
    if (exact) return exact;
    for (const [key, provider] of this.providers) {
      if (key.toLowerCase() === id.toLowerCase()) return provider;
    }
    return undefined;
  }

  private registryUnavailable(providerId: string): ProviderAccessDenial {
    return {
      reason: "PROVIDER_UNKNOWN",
      providerId,
      message: "The server could not check which AI models you may use. Try again in a moment.",
    };
  }

  private refuse(denial: ProviderAccessDenial): never {
    this.context?.warn?.(`[ReactorProviderService] AI provider access refused: ${denial.reason}`, {
      providerId: denial.providerId,
      modelId: denial.modelId ?? null,
      requiredRoles: denial.requiredRoles ?? null,
      userId: this.currentUserId(),
    });
    throw new ProviderAccessError(denial);
  }

  /** Throws a `ProviderAccessError` when the current user may not use the provider. */
  async assertProviderAccess(providerId: string): Promise<void> {
    await this.ensureLoaded();
    const denial = this.registryReadFailed
      ? this.registryUnavailable(providerId)
      : denyProvider(this.context, this.findProvider(providerId), providerId);
    if (denial) this.refuse(denial);
  }

  /**
   * Throws a `ProviderAccessError` when the current user may not use this model on this
   * provider. Called for every chat request before it is sent.
   */
  async assertModelAccess(providerId: string, modelId?: string | null): Promise<void> {
    await this.ensureLoaded();
    const denial = this.registryReadFailed
      ? this.registryUnavailable(providerId)
      : denyModel(this.context, this.findProvider(providerId), modelId, providerId);
    if (denial) this.refuse(denial);
  }

  /** Every role that limits a provider or model, for the server's role catalogue. */
  async getAccessRoles(): Promise<string[]> {
    await this.ensureLoaded();
    return accessRolesOf(Array.from(this.providers.values()));
  }

  async registerProvider(providerConfig: ProviderConfig): Promise<ProviderConfig> {
    this.providers.set(providerConfig.id, providerConfig);
    if (ReactorPostgresDataSource.isInitialized) {
      try {
        const repo = ReactorPostgresDataSource.getRepository(ReactoryAiProvider);
        let entity = await repo.findOne({ where: { id: providerConfig.id } });
        if (!entity) {
          entity = new ReactoryAiProvider();
          entity.id = providerConfig.id;
        }
        entity.name = providerConfig.name;
        entity.endpointUrl = providerConfig.endpointUrl;
        entity.apiVersion = providerConfig.apiVersion;
        entity.authComponentFqn = providerConfig.authComponentFqn;
        entity.defaultModelId = providerConfig.defaultModel;
        entity.capabilities = providerConfig.capabilities || [];
        entity.credentialRequirements = providerConfig.credentialRequirements || [];
        entity.credentialEnvVars = providerConfig.credentialEnvVars || {};
        entity.roles = providerConfig.roles || ['USER'];
        entity.rateLimits = providerConfig.rateLimits;
        entity.status = providerConfig.status;
        entity.authMethod = normalizeAuthMethod(providerConfig.authMethod);
        entity.oauthConfig = providerConfig.oauth ?? null;
        entity.awsConfig = providerConfig.aws ?? null;
        await repo.save(entity);
      ReactorProviderService.registryRevision++;
      } catch (err) {
        this.context?.warn?.(`[ReactorProviderService] registerProvider DB sync failed: ${(err as Error)?.message}`);
      }
    }
    return providerConfig;
  }

  async updateProviderStatus(providerId: string, status: Partial<ProviderConfig["status"]>): Promise<ProviderConfig> {
    const provider = await this.getProvider(providerId);
    if (!provider) {
      throw new Error(`Provider ${providerId} not found`);
    }

    provider.status = {
      ...provider.status,
      ...status,
      lastChecked: new Date(),
    };

    this.providers.set(providerId, provider);

    if (ReactorPostgresDataSource.isInitialized) {
      try {
        const repo = ReactorPostgresDataSource.getRepository(ReactoryAiProvider);
        const entity = await repo.findOne({ where: { id: providerId } });
        if (entity) {
          entity.status = provider.status;
          await repo.save(entity);
      ReactorProviderService.registryRevision++;
        }
      } catch (err) {
        this.context?.warn?.(`[ReactorProviderService] updateProviderStatus DB sync failed: ${(err as Error)?.message}`);
      }
    }

    return provider;
  }

  /**
   * Create a new AI provider entity
   */
  async createProvider(input: any): Promise<ProviderConfig> {
    if (!input.id || !input.name) {
      throw new Error("Provider id and name are required");
    }
    const id = input.id.trim();
    const auth = resolveProviderAuthSettings({ authMethod: input.authMethod, oauth: input.oauth, aws: input.aws });
    const authMethod: ProviderAuthMethod = auth.authMethod ?? "API_KEY";
    // A sign-in provider has no server credentials to probe; each user signs in.
    // An AWS provider uses the server's credential chain; the connection test proves it.
    const initiallyAvailable = authMethod === "OAUTH_DEVICE" || authMethod === "AWS_SIGV4";
    this.assertMayMapEnvironment(input.credentialEnvVars, undefined);
    if (ReactorPostgresDataSource.isInitialized) {
      const repo = ReactorPostgresDataSource.getRepository(ReactoryAiProvider);
      const existing = await repo.findOne({ where: { id } });
      if (existing) {
        throw new Error(`Provider with id '${id}' already exists`);
      }
      const entity = new ReactoryAiProvider();
      entity.id = id;
      entity.name = input.name;
      entity.description = input.description;
      entity.providerType = input.providerType || id.toLowerCase();
      entity.endpointUrl = input.endpointUrl;
      entity.apiVersion = input.apiVersion;
      entity.authComponentFqn = input.authComponentFqn;
      entity.defaultModelId = input.defaultModelId;
      entity.credentialRequirements = input.credentialRequirements || [];
      entity.credentialEnvVars = normalizeCredentialEnvVars(input.credentialEnvVars);
      entity.capabilities = input.capabilities || [];
      entity.roles = providerRoles(input.roles);
      entity.rateLimits = input.rateLimits;
      entity.authMethod = authMethod;
      entity.oauthConfig = auth.oauth ?? null;
      entity.awsConfig = auth.aws ?? null;
      entity.promptCaching = normalizePromptCaching(input.promptCaching) ?? null;
      entity.status = input.status || {
        available: initiallyAvailable,
        lastChecked: new Date(),
        uptime: 99.9,
        responseTime: 350,
        errorRate: 0.1,
      };
      entity.isEnabled = input.isEnabled !== false;
      entity.isSystem = false;
      entity.organizationId = input.organizationId;
      entity.createdBy = (this.context?.user as any)?._id?.toString?.();
      await repo.save(entity);
      ReactorProviderService.registryRevision++;
      await this.ensureLoaded(true);
      return (await this.getProvider(id)) as ProviderConfig;
    }

    const config: ProviderConfig = {
      id,
      name: input.name,
      description: input.description,
      providerType: input.providerType || id.toLowerCase(),
      endpointUrl: input.endpointUrl,
      apiVersion: input.apiVersion,
      authComponentFqn: input.authComponentFqn,
      defaultModel: input.defaultModelId,
      promptCaching: normalizePromptCaching(input.promptCaching),
      capabilities: input.capabilities || [],
      credentialRequirements: input.credentialRequirements || [],
      credentialEnvVars: normalizeCredentialEnvVars(input.credentialEnvVars),
      roles: providerRoles(input.roles),
      rateLimits: input.rateLimits,
      isEnabled: input.isEnabled !== false,
      authMethod,
      ...(auth.oauth ? { oauth: auth.oauth } : {}),
      ...(auth.aws ? { aws: auth.aws } : {}),
      models: [],
      status: {
        available: initiallyAvailable,
        lastChecked: new Date(),
        uptime: 99.9,
        responseTime: 350,
        errorRate: 0.1,
      },
    };
    this.providers.set(id, config);
    return config;
  }

  /**
   * Refuses a change to which environment variables hold a provider's credentials, except by a
   * SUPERADMIN. The value of a mapped variable is sent to the provider's endpoint, which an ADMIN
   * can also set, so choosing the variable is the same as reading any secret of the server.
   * The editor sends the mapping with every save, so an unchanged one is allowed.
   */
  private assertMayMapEnvironment(next: unknown, current: Record<string, string> | null | undefined): void {
    if (next === undefined) return;
    const canonical = (mapping: Record<string, string>) => JSON.stringify(Object.entries(mapping).sort(([a], [b]) => (a < b ? -1 : 1)));
    if (canonical(normalizeCredentialEnvVars(next)) === canonical(current ?? {})) return;
    let allowed = false;
    try {
      allowed = this.context?.hasRole?.("SUPERADMIN") === true;
    } catch {
      // The anonymous fallback user's hasRole throws.
    }
    if (!allowed) {
      throw new Error(
        "Only a SUPERADMIN can change which environment variables hold a provider's credentials. " +
          "To give everyone in this app a key, set the app key instead."
      );
    }
  }

  /**
   * Update an existing AI provider entity
   */
  async updateProvider(id: string, input: any): Promise<ProviderConfig> {
    if (ReactorPostgresDataSource.isInitialized) {
      const repo = ReactorPostgresDataSource.getRepository(ReactoryAiProvider);
      const entity = await repo.findOne({ where: { id }, relations: ['models'] });
      if (!entity) {
        throw new Error(`Provider '${id}' not found`);
      }
      this.assertMayMapEnvironment(input.credentialEnvVars, entity.credentialEnvVars);
      const auth = resolveProviderAuthSettings(
        { authMethod: input.authMethod, oauth: input.oauth, aws: input.aws },
        { authMethod: entity.authMethod, oauth: entity.oauthConfig, aws: entity.awsConfig }
      );
      if (auth.authMethod !== undefined) entity.authMethod = auth.authMethod;
      if (auth.oauth !== undefined) entity.oauthConfig = auth.oauth;
      if (auth.aws !== undefined) entity.awsConfig = auth.aws;
      if (input.name !== undefined) entity.name = input.name;
      if (input.description !== undefined) entity.description = input.description;
      if (input.providerType !== undefined) entity.providerType = input.providerType;
      if (input.endpointUrl !== undefined) entity.endpointUrl = input.endpointUrl;
      if (input.apiVersion !== undefined) entity.apiVersion = input.apiVersion;
      if (input.authComponentFqn !== undefined) entity.authComponentFqn = input.authComponentFqn;
      if (input.defaultModelId !== undefined) entity.defaultModelId = input.defaultModelId;
      if (input.credentialRequirements !== undefined) entity.credentialRequirements = input.credentialRequirements;
      if (input.credentialEnvVars !== undefined) entity.credentialEnvVars = normalizeCredentialEnvVars(input.credentialEnvVars);
      if (input.capabilities !== undefined) entity.capabilities = input.capabilities;
      if (input.roles !== undefined) entity.roles = providerRoles(input.roles);
      if (input.rateLimits !== undefined) entity.rateLimits = input.rateLimits;
      if (input.promptCaching !== undefined) entity.promptCaching = normalizePromptCaching(input.promptCaching) ?? null;
      if (input.status !== undefined) entity.status = { ...entity.status, ...input.status };
      if (input.isEnabled !== undefined) entity.isEnabled = input.isEnabled;
      await repo.save(entity);
      ReactorProviderService.registryRevision++;
      await this.ensureLoaded(true);
      return (await this.getProvider(id)) as ProviderConfig;
    }

    const provider = this.providers.get(id);
    if (!provider) throw new Error(`Provider '${id}' not found`);
    this.assertMayMapEnvironment(input.credentialEnvVars, provider.credentialEnvVars);
    const auth = resolveProviderAuthSettings(
      { authMethod: input.authMethod, oauth: input.oauth, aws: input.aws },
      { authMethod: provider.authMethod, oauth: provider.oauth, aws: provider.aws }
    );
    if (auth.authMethod !== undefined) provider.authMethod = auth.authMethod;
    if (auth.oauth !== undefined) provider.oauth = auth.oauth ?? undefined;
    if (auth.aws !== undefined) provider.aws = auth.aws ?? undefined;
    if (input.name !== undefined) provider.name = input.name;
    if (input.description !== undefined) provider.description = input.description;
    if (input.providerType !== undefined) provider.providerType = input.providerType;
    if (input.isEnabled !== undefined) provider.isEnabled = input.isEnabled;
    if (input.endpointUrl !== undefined) provider.endpointUrl = input.endpointUrl;
    if (input.apiVersion !== undefined) provider.apiVersion = input.apiVersion;
    if (input.authComponentFqn !== undefined) provider.authComponentFqn = input.authComponentFqn;
    if (input.defaultModelId !== undefined) provider.defaultModel = input.defaultModelId;
    if (input.capabilities !== undefined) provider.capabilities = input.capabilities;
    if (input.roles !== undefined) provider.roles = providerRoles(input.roles);
    if (input.rateLimits !== undefined) provider.rateLimits = input.rateLimits;
    if (input.credentialRequirements !== undefined) provider.credentialRequirements = input.credentialRequirements;
    if (input.credentialEnvVars !== undefined) provider.credentialEnvVars = normalizeCredentialEnvVars(input.credentialEnvVars);
    if (input.promptCaching !== undefined) provider.promptCaching = normalizePromptCaching(input.promptCaching);
    return provider;
  }

  /**
   * Delete an AI provider entity and its models
   */
  async deleteProvider(id: string): Promise<boolean> {
    if (ReactorPostgresDataSource.isInitialized) {
      const repo = ReactorPostgresDataSource.getRepository(ReactoryAiProvider);
      const entity = await repo.findOne({ where: { id } });
      if (!entity) return false;
      await repo.remove(entity);
      ReactorProviderService.registryRevision++;
      await this.ensureLoaded(true);
      return true;
    }
    const existed = this.providers.delete(id);
    return existed;
  }

  /**
   * Create a new AI model entity
   */
  private async validateModelThinking(providerId: string, modelId: string, thinking: any, maxTokens?: number) {
    const routed = await this.resolveServiceType(providerId);
    const provider = (await this.getThinkingProvider(providerId)) ?? { id: providerId };
    validateThinkingAdapter(thinkingTypeFor(routed, provider, modelId), modelId, thinking, maxTokens);
  }

  async createModel(input: any): Promise<ProviderModelConfig> {
    validateThinkingSupport(input.thinking);
    if (!input.providerId || !input.modelKey || !input.name) {
      throw new Error("providerId, modelKey, and name are required");
    }
    await this.validateModelThinking(input.providerId, input.modelKey, input.thinking, input.maxOutputTokens);
    if (ReactorPostgresDataSource.isInitialized) {
      const modelRepo = ReactorPostgresDataSource.getRepository(ReactoryAiModel);
      const existing = await modelRepo.findOne({
        where: { providerId: input.providerId, modelKey: input.modelKey },
      });
      if (existing) {
        throw new Error(`Model '${input.modelKey}' already exists under provider '${input.providerId}'`);
      }
      const model = new ReactoryAiModel();
      model.providerId = input.providerId;
      model.modelKey = input.modelKey;
      model.name = input.name;
      model.version = input.version;
      model.contextLength = input.contextLength;
      model.maxOutputTokens = input.maxOutputTokens;
      model.capabilities = input.capabilities || [];
      model.supportsStreaming = input.supportsStreaming !== false;
      model.supportedTools = input.supportedTools || ['function-calling'];
      model.supportedMediaTypes = input.supportedMediaTypes || ['text'];
      model.inputCostPerTokenUsdCents = input.inputCostPerTokenUsdCents;
      model.outputCostPerTokenUsdCents = input.outputCostPerTokenUsdCents;
      model.costPerToken = input.costPerToken;
      model.rpm = input.rpm;
      model.itpm = input.itpm;
      model.otpm = input.otpm;
      model.maxParallelRequests = input.maxParallelRequests;
      model.samplingConfig = input.sampling;
      model.thinkingConfig = input.thinking;
      model.promptCaching = normalizePromptCaching(input.promptCaching) ?? null;
      model.cacheHitCostPerTokenUsdCents = input.cacheHitCostPerTokenUsdCents;
      model.cacheMissCostPerTokenUsdCents = input.cacheMissCostPerTokenUsdCents;
      model.cacheWriteCostPerTokenUsdCents = input.cacheWriteCostPerTokenUsdCents;
      model.roles = modelRoles(input.roles);
      model.isEnabled = input.isEnabled !== false;
      model.sortOrder = input.sortOrder || 0;
      await modelRepo.save(model);
      ReactorProviderService.registryRevision++;
      await this.appendPriceHistory(model);
      await this.ensureLoaded(true);
      const provider = await this.getProvider(input.providerId);
      const found = provider?.models.find((m) => m.id === input.modelKey);
      if (found) return found;
    }

    const provider = this.providers.get(input.providerId);
    if (!provider) throw new Error(`Provider '${input.providerId}' not found`);
    const modelConfig: ProviderModelConfig = {
      id: input.modelKey,
      providerId: input.providerId,
      name: input.name,
      version: input.version,
      capabilities: input.capabilities || [],
      contextLength: input.contextLength,
      maxOutputTokens: input.maxOutputTokens,
      supportsStreaming: input.supportsStreaming !== false,
      supportedTools: input.supportedTools || ['function-calling'],
      supportedMediaTypes: input.supportedMediaTypes || ['text'],
      inputCostPerTokenUsdCents: input.inputCostPerTokenUsdCents,
      outputCostPerTokenUsdCents: input.outputCostPerTokenUsdCents,
      cacheHitCostPerTokenUsdCents: input.cacheHitCostPerTokenUsdCents,
      cacheMissCostPerTokenUsdCents: input.cacheMissCostPerTokenUsdCents,
      cacheWriteCostPerTokenUsdCents: input.cacheWriteCostPerTokenUsdCents,
      costPerToken: input.costPerToken,
      rpm: input.rpm,
      itpm: input.itpm,
      otpm: input.otpm,
      maxParallelRequests: input.maxParallelRequests,
      roles: modelRoles(input.roles),
      isEnabled: input.isEnabled !== false,
      sortOrder: input.sortOrder || 0,
      sampling: input.sampling,
      thinking: input.thinking,
      promptCaching: normalizePromptCaching(input.promptCaching),
    };
    provider.models.push(modelConfig);
    return modelConfig;
  }

  /**
   * Update an existing AI model entity
   */
  /**
   * Append a price-list entry for a model whose rates were just written.
   *
   * The price list is append-only: the current price is the latest
   * `effective_from`, and every earlier entry remains as history. Nothing is
   * appended for a model carrying no rates at all (a local model, or one whose
   * prices simply were not set) — a row of NULLs is not a price.
   *
   * Never throws: a price write must not fail the admin edit, and a missing
   * history entry is survivable (the turn's own `cost_usd_cents` snapshot is
   * authoritative for reporting).
   */
  private async appendPriceHistory(model: ReactoryAiModel): Promise<void> {
    if (!ReactorPostgresDataSource.isInitialized) return;

    const rates = [
      model.inputCostPerTokenUsdCents,
      model.outputCostPerTokenUsdCents,
      model.cacheHitCostPerTokenUsdCents,
      model.cacheMissCostPerTokenUsdCents,
      model.cacheWriteCostPerTokenUsdCents,
    ];
    if (!rates.some((value) => value !== null && value !== undefined)) return;

    try {
      await ReactorPostgresDataSource.query(
        `INSERT INTO reactory_ai_model_pricing
           ("modelKey", "providerId", currency,
            "inputCostPerTokenUsdCents", "outputCostPerTokenUsdCents",
            "cacheHitCostPerTokenUsdCents", "cacheMissCostPerTokenUsdCents",
            "cacheWriteCostPerTokenUsdCents",
            effective_from, created_at, updated_at)
         VALUES ($1, $2, 'USD', $3, $4, $5, $6, $7, now(), now(), now())`,
        [
          model.modelKey,
          String(model.providerId).toLowerCase(),
          model.inputCostPerTokenUsdCents ?? null,
          model.outputCostPerTokenUsdCents ?? null,
          model.cacheHitCostPerTokenUsdCents ?? null,
          model.cacheMissCostPerTokenUsdCents ?? null,
          model.cacheWriteCostPerTokenUsdCents ?? null,
        ]
      );
    } catch (err: any) {
      this.context?.warn?.(
        `[pricing] failed to append price history for ${model.providerId}/${model.modelKey}: ${err?.message}`
      );
    }
  }

  async updateModel(modelId: string, input: any): Promise<ProviderModelConfig> {
    validateThinkingSupport(input.thinking);
    if (ReactorPostgresDataSource.isInitialized) {
      const modelRepo = ReactorPostgresDataSource.getRepository(ReactoryAiModel);
      // `modelId` is the model key when called from GraphQL, so it must not be
      // used verbatim against the uuid primary key column.
      const model = await findModelEntity(modelRepo, modelId, input?.providerId);
      if (!model) throw new Error(`Model '${modelId}' not found`);
      if (input.thinking !== undefined || input.maxOutputTokens !== undefined) await this.validateModelThinking(
        model.providerId, model.modelKey, input.thinking !== undefined ? input.thinking : model.thinkingConfig,
        input.maxOutputTokens ?? model.maxOutputTokens);

      if (input.name !== undefined) model.name = input.name;
      if (input.version !== undefined) model.version = input.version;
      if (input.contextLength !== undefined) model.contextLength = input.contextLength;
      if (input.maxOutputTokens !== undefined) model.maxOutputTokens = input.maxOutputTokens;
      if (input.capabilities !== undefined) model.capabilities = input.capabilities;
      if (input.supportsStreaming !== undefined) model.supportsStreaming = input.supportsStreaming;
      if (input.supportedTools !== undefined) model.supportedTools = input.supportedTools;
      if (input.supportedMediaTypes !== undefined) model.supportedMediaTypes = input.supportedMediaTypes;
      if (input.inputCostPerTokenUsdCents !== undefined) model.inputCostPerTokenUsdCents = input.inputCostPerTokenUsdCents;
      if (input.outputCostPerTokenUsdCents !== undefined) model.outputCostPerTokenUsdCents = input.outputCostPerTokenUsdCents;
      if (input.cacheHitCostPerTokenUsdCents !== undefined) model.cacheHitCostPerTokenUsdCents = input.cacheHitCostPerTokenUsdCents;
      if (input.cacheMissCostPerTokenUsdCents !== undefined) model.cacheMissCostPerTokenUsdCents = input.cacheMissCostPerTokenUsdCents;
      if (input.cacheWriteCostPerTokenUsdCents !== undefined) model.cacheWriteCostPerTokenUsdCents = input.cacheWriteCostPerTokenUsdCents;
      if (input.costPerToken !== undefined) model.costPerToken = input.costPerToken;
      if (input.rpm !== undefined) model.rpm = input.rpm;
      if (input.itpm !== undefined) model.itpm = input.itpm;
      if (input.otpm !== undefined) model.otpm = input.otpm;
      if (input.sampling !== undefined) model.samplingConfig = input.sampling;
      if (input.thinking !== undefined) model.thinkingConfig = input.thinking;
      if (input.promptCaching !== undefined) model.promptCaching = normalizePromptCaching(input.promptCaching) ?? null;
      if (input.roles !== undefined) model.roles = modelRoles(input.roles);
      if (input.isEnabled !== undefined) model.isEnabled = input.isEnabled;
      if (input.sortOrder !== undefined) model.sortOrder = input.sortOrder;
      await modelRepo.save(model);
      ReactorProviderService.registryRevision++;
      const ratesTouched = [
        'inputCostPerTokenUsdCents',
        'outputCostPerTokenUsdCents',
        'cacheHitCostPerTokenUsdCents',
        'cacheMissCostPerTokenUsdCents',
        'cacheWriteCostPerTokenUsdCents',
      ].some((key) => (input as any)[key] !== undefined);
      if (ratesTouched) await this.appendPriceHistory(model);
      await this.ensureLoaded(true);
      const provider = await this.getProvider(model.providerId);
      const found = provider?.models.find((m) => m.id === model?.modelKey);
      if (found) return found;
    }

    for (const provider of this.providers.values()) {
      if (input.providerId && provider.id !== input.providerId) continue;
      const m = provider.models.find((mod) => mod.id === modelId);
      if (m) {
        if (input.thinking !== undefined || input.maxOutputTokens !== undefined) await this.validateModelThinking(
          provider.id, m.id, input.thinking !== undefined ? input.thinking : m.thinking,
          input.maxOutputTokens ?? m.maxOutputTokens);
        if (input.name !== undefined) m.name = input.name;
        if (input.version !== undefined) m.version = input.version;
        if (input.contextLength !== undefined) m.contextLength = input.contextLength;
        if (input.maxOutputTokens !== undefined) m.maxOutputTokens = input.maxOutputTokens;
        if (input.capabilities !== undefined) m.capabilities = input.capabilities;
        if (input.supportsStreaming !== undefined) m.supportsStreaming = input.supportsStreaming;
        if (input.supportedTools !== undefined) m.supportedTools = input.supportedTools;
        if (input.supportedMediaTypes !== undefined) m.supportedMediaTypes = input.supportedMediaTypes;
        if (input.inputCostPerTokenUsdCents !== undefined) m.inputCostPerTokenUsdCents = input.inputCostPerTokenUsdCents;
        if (input.outputCostPerTokenUsdCents !== undefined) m.outputCostPerTokenUsdCents = input.outputCostPerTokenUsdCents;
        if (input.cacheHitCostPerTokenUsdCents !== undefined) m.cacheHitCostPerTokenUsdCents = input.cacheHitCostPerTokenUsdCents;
        if (input.cacheMissCostPerTokenUsdCents !== undefined) m.cacheMissCostPerTokenUsdCents = input.cacheMissCostPerTokenUsdCents;
        if (input.cacheWriteCostPerTokenUsdCents !== undefined) m.cacheWriteCostPerTokenUsdCents = input.cacheWriteCostPerTokenUsdCents;
        if (input.costPerToken !== undefined) m.costPerToken = input.costPerToken;
        if (input.rpm !== undefined) m.rpm = input.rpm;
        if (input.itpm !== undefined) m.itpm = input.itpm;
        if (input.otpm !== undefined) m.otpm = input.otpm;
        if (input.maxParallelRequests !== undefined) m.maxParallelRequests = input.maxParallelRequests;
        if (input.roles !== undefined) m.roles = modelRoles(input.roles);
        if (input.isEnabled !== undefined) m.isEnabled = input.isEnabled;
        if (input.sortOrder !== undefined) m.sortOrder = input.sortOrder;
        if (input.sampling !== undefined) m.sampling = input.sampling;
        if (input.thinking !== undefined) m.thinking = input.thinking;
        if (input.promptCaching !== undefined) m.promptCaching = normalizePromptCaching(input.promptCaching);
        return m;
      }
    }
    throw new Error(`Model '${modelId}' not found`);
  }

  /**
   * Delete an AI model entity
   */
  async deleteModel(modelId: string, providerId?: string): Promise<boolean> {
    if (ReactorPostgresDataSource.isInitialized) {
      const modelRepo = ReactorPostgresDataSource.getRepository(ReactoryAiModel);
      const model = await findModelEntity(modelRepo, modelId, providerId);
      if (!model) return false;
      await modelRepo.remove(model);
      ReactorProviderService.registryRevision++;
      await this.ensureLoaded(true);
      return true;
    }

    for (const provider of this.providers.values()) {
      const idx = provider.models.findIndex((m) => m.id === modelId);
      if (idx >= 0) {
        provider.models.splice(idx, 1);
        return true;
      }
    }
    return false;
  }

  /**
   * Test connection and credentials for an AI provider
   */
  async testProviderConnection(
    providerId: string,
    testModelId?: string
  ): Promise<{ success: boolean; latencyMs: number; message: string; details?: any }> {
    const start = Date.now();
    try {
      const provider = await this.getProvider(providerId);
      if (!provider) {
        return {
          success: false,
          latencyMs: 0,
          message: `Provider '${providerId}' not found`,
        };
      }

      const authMethod = normalizeAuthMethod(provider.authMethod);
      if (authMethod === 'AWS_SIGV4') {
        // Loaded on demand so the AWS SDK is only required where Bedrock is used.
        const { resolveBedrockConnectionSettings, testBedrockConnection } = await import('./providers/bedrockClient');
        const result = await testBedrockConnection(
          resolveBedrockConnectionSettings(provider),
          testModelId || provider.defaultModel || undefined,
        );
        await this.updateProviderStatus(providerId, {
          available: result.success,
          responseTime: result.latencyMs,
          lastChecked: new Date(),
        });
        return result;
      }
      const creds = await this.resolveProviderCredentials(providerId);
      if (creds.source === 'none' && authMethod === 'OAUTH_DEVICE') {
        return {
          success: false,
          latencyMs: 0,
          message: `Sign in to ${provider.name || providerId} first.`,
        };
      }
      if (creds.source === 'none' && authMethod !== 'NONE' && !['ollama'].includes(providerId.toLowerCase())) {
        return {
          success: false,
          latencyMs: 0,
          message: `No credentials configured for provider '${providerId}' (source: none)`,
        };
      }

      // A sign-in provider hands out a current access token per request; the
      // connection test goes through the same path (refreshing when needed).
      let bearerToken: string | undefined = creds.apiKey;
      if (typeof creds.apiKeyProvider === 'function') {
        try {
          bearerToken = await creds.apiKeyProvider();
        } catch (tokenErr) {
          return {
            success: false,
            latencyMs: Date.now() - start,
            message:
              tokenErr instanceof ProviderSignInError
                ? tokenErr.message
                : `Could not get an access token for ${provider.name || providerId}.`,
          };
        }
      }

      const endpoint = creds.endpoint || provider.endpointUrl;
      if (!endpoint) {
        return {
          success: false,
          latencyMs: 0,
          message: `No endpoint URL configured for provider '${providerId}'`,
        };
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 10000);
      try {
        const response = await fetch(endpoint, {
          method: 'GET',
          headers: bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {},
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
        const latencyMs = Date.now() - start;
        const isReachable = response.status < 500;
        const msg = isReachable
          ? `Provider '${providerId}' reached in ${latencyMs}ms (HTTP ${response.status})`
          : `Provider '${providerId}' returned HTTP ${response.status}`;

        await this.updateProviderStatus(providerId, {
          available: isReachable,
          responseTime: latencyMs,
          lastChecked: new Date(),
        });

        return {
          success: isReachable,
          latencyMs,
          message: msg,
          details: { status: response.status, statusText: response.statusText, source: creds.source },
        };
      } catch (fetchErr) {
        clearTimeout(timeoutId);
        const latencyMs = Date.now() - start;
        return {
          success: false,
          latencyMs,
          message: `Connection failed: ${(fetchErr as Error)?.message}`,
        };
      }
    } catch (err) {
      return {
        success: false,
        latencyMs: Date.now() - start,
        message: `Error testing provider: ${(err as Error)?.message}`,
      };
    }
  }

  /**
   * Re-sync baseline providers from providers.yaml into PostgreSQL
   */
  async syncFromYaml(overwrite: boolean = false): Promise<{ providersCount: number; modelsCount: number }> {
    if (ReactorPostgresDataSource.isInitialized) {
      const stats = await seedAiProviders(ReactorPostgresDataSource, overwrite);
      ReactorProviderService.registryRevision++;
      await this.ensureLoaded(true);
      return stats;
    }
    const yamlProviders = loadProviders();
    this.providers.clear();
    for (const p of yamlProviders) {
      this.providers.set(p.id, this.withThinkingProfiles(p));
    }
    return {
      providersCount: yamlProviders.length,
      modelsCount: yamlProviders.reduce((acc, p) => acc + p.models.length, 0),
    };
  }

  /**
   * Provider types with a dedicated service of their own. A registry provider of
   * one of these types is served by that service whatever its id, so a gateway
   * such as `claude-gateway` (providerType `anthropic`) reaches AnthropicService,
   * and any Amazon Bedrock provider (providerType `bedrock`, e.g. one per region)
   * reaches AWSBedrockService. Every other provider keeps routing by id, as it
   * always has.
   */
  private static TYPE_ROUTED_SERVICES = new Set<string>(["anthropic", "bedrock"]);

  /**
   * The routing key for a provider: its type when that type has its own service,
   * else its lowercased id. Reads the in-memory map, so callers await
   * `ensureLoaded()` first: a provider that exists only in PostgreSQL is not in the
   * YAML bootstrap map until hydration finishes.
   */
  private serviceTypeOf(providerId: string): string {
    const id = `${providerId ?? ""}`.toLowerCase();
    let provider = this.providers.get(providerId) ?? this.providers.get(id);
    if (!provider) {
      // Registry ids may be mixed case ("Claude-Gateway") while conversations carry them lowercased.
      for (const [key, value] of this.providers) {
        if (key.toLowerCase() === id) {
          provider = value;
          break;
        }
      }
    }
    return this.routingKey(id, provider?.providerType);
  }

  private routingKey(providerId: string, providerType?: string): string {
    const type = `${providerType ?? ""}`.toLowerCase();
    return ReactorProviderService.TYPE_ROUTED_SERVICES.has(type) ? type : `${providerId}`.toLowerCase();
  }

  /**
   * Fills in the thinking capabilities of known models that their entries leave out, so the
   * chat can offer a control for them. In memory only; see ai/providers/thinking-profiles.yaml.
   */
  private withThinkingProfiles(provider: ProviderConfig): ProviderConfig {
    const type = this.routingKey(provider.id, provider.providerType);
    return {
      ...provider,
      models: (provider.models ?? []).map((model) => ({
        ...model,
        thinking: applyThinkingProfile(thinkingTypeFor(type, provider, model.id), model.id, model.thinking, model.maxOutputTokens),
      })),
    };
  }

  /**
   * Which service handles a provider's chats: "anthropic", "bedrock", "google",
   * "ollama", or anything else for the OpenAI-compatible service. See
   * TYPE_ROUTED_SERVICES.
   */
  async resolveServiceType(providerId: string): Promise<string> {
    await this.ensureLoaded();
    return this.serviceTypeOf(providerId);
  }

  async getAdapter(providerId: string): Promise<any> {
    await this.ensureLoaded();
    // Adapters are registered under lowercase provider-type keys (e.g. "ollama").
    // Provider IDs from the registry may be cased differently (e.g. "Ollama"),
    // so normalize before lookup to avoid returning undefined. A provider whose
    // type has its own service (see TYPE_ROUTED_SERVICES) uses that type's adapter.
    const known =
      this.adapters.get(providerId) ??
      this.adapters.get(providerId?.toLowerCase()) ??
      this.adapters.get(this.serviceTypeOf(providerId));
    if (known || !providerId || !this.openaiCompatibleAdapterFactory) return known;

    // Any provider id without a dedicated adapter is routed to OpenAIService by
    // `executeProviderChat`, so its responses are OpenAI-shaped. Returning
    // undefined here made every such turn fail with a TypeError on
    // `adapter.adaptResponse` after the model had already answered.
    const id = String(providerId).toLowerCase();
    const provider = this.providers.get(providerId) ?? this.providers.get(id);
    return this.openaiCompatibleAdapterFactory(
      provider?.name || providerId,
      `/api/reactor/stream/${encodeURIComponent(id)}`
    );
  }


  /**
   * Provider types that have a wired structured-output implementation.
   * The OpenAI-compatible service also serves x-ai, copilot and azure-openai.
   */
  private static STRUCTURED_OUTPUT_PROVIDERS = new Set<string>([
    "openai",
    "xai",
    "x-ai",
    "copilot",
    "azure-openai",
    "google",
    "anthropic",
    "ollama",
  ]);

  /**
   * Whether the given provider/model can honour a structured-output request.
   *
   * - The provider must have a wired implementation (unwired providers such as
   *   amazon/cohere/deepseek return false — the request would fail at the SDK).
   * - A model may explicitly opt in by listing `structured-output` in its
   *   registry `capabilities`, or opt out with `no-structured-output`. Absent
   *   either flag, a wired provider defaults to supported (the SDKs support it
   *   broadly), matching the permissive default used for function calling.
   */
  async modelSupportsStructuredOutput(
    providerId: string,
    modelId?: string,
  ): Promise<boolean> {
    await this.ensureLoaded();
    const normalized = (providerId || "").toLowerCase();
    if (
      !ReactorProviderService.STRUCTURED_OUTPUT_PROVIDERS.has(normalized) &&
      !ReactorProviderService.STRUCTURED_OUTPUT_PROVIDERS.has(this.serviceTypeOf(providerId))
    ) {
      return false;
    }
    if (!modelId) return true;
    try {
      const provider = await this.getProvider(normalized);
      const model = provider?.models?.find((m) => m.id === modelId);
      const caps = model?.capabilities;
      if (caps?.includes("no-structured-output")) return false;
      if (caps?.includes("structured-output")) return true;
      return true; // wired provider default
    } catch {
      // Registry lookup failure should not block a wired provider.
      return true;
    }
  }

  /**
   * Log models that consume a context window but declare none. Non-fatal by design:
   * an incomplete registry must not stop the platform from booting.
   */
  private reportMissingContextLengths(providers: ProviderConfig[]): void {
    try {
      const gaps = findMissingContextLengths(providers);
      if (gaps.length === 0) return;

      const summary = gaps
        .slice(0, 20)
        .map((g) => `${g.providerId}/${g.modelId}`)
        .join(", ");

      const message =
        `[ReactorProviderService] ${gaps.length} model(s) consume a context window but declare no contextLength ` +
        `and will fall back to an invented limit: ${summary}${gaps.length > 20 ? ", …" : ""}. ` +
        `Declare contextLength in providers.yaml.`;

      if (typeof this.context?.warn === "function") {
        this.context.warn(message, { gaps });
      } else {
        console.warn(message);
      }
    } catch {
      // A validation pass must never break provider loading.
    }
  }

  /**
   * Resolve the context-window limit for a model from the provider registry.
   *
   * Scope is deliberately one provider: a model id found under a *different* provider
   * must never lend its limit to a conversation served elsewhere. The previous
   * implementation scanned every provider and returned the first match, which is how
   * a `deepseek-flash` conversation (declared 64 000) could be reported as having a
   * 1 000 000 window taken from an unrelated vendor's model of the same name.
   */
  async resolveModelContextLength(
    modelId?: string,
    providerId?: string
  ): Promise<IModelContextLengthResolution> {
    await this.ensureLoaded();

    const requestedModelId = modelId ? String(modelId).trim() : null;
    const requestedProviderId = providerId ? String(providerId).trim().toLowerCase() : null;

    const unresolved = (
      source: IModelContextLengthResolution["source"],
      value: number | null
    ): IModelContextLengthResolution => ({
      value,
      source,
      authoritative: false,
      providerId: requestedProviderId,
      modelId: requestedModelId,
    });

    if (requestedModelId && requestedProviderId) {
      const provider = await this.getProvider(requestedProviderId);

      if (provider) {
        const model = provider.models?.find((m) => m.id === requestedModelId);

        if (model?.contextLength && model.contextLength > 0) {
          this.context?.debug?.(
            `[ReactorProviderService] context window resolved from registry: ${requestedProviderId}/${requestedModelId} = ${model.contextLength}`,
            { providerId: requestedProviderId, modelId: requestedModelId, source: "model-declared" }
          );
          return {
            value: model.contextLength,
            source: "model-declared",
            authoritative: true,
            providerId: provider.id ?? requestedProviderId,
            modelId: requestedModelId,
          };
        }

        // Found the provider, but the model is absent or declares no contextLength.
        // Both are configuration gaps, not evidence about the window size.
        this.context?.warn?.(
          `[ReactorProviderService] model ${requestedModelId} under provider ${requestedProviderId} ` +
            (model
              ? "declares no contextLength in the provider registry"
              : "was not found in the provider registry") +
            `; using a fallback context window. Declare contextLength in providers.yaml for the model.`,
          { providerId: requestedProviderId, modelId: requestedModelId, modelFound: !!model }
        );
      } else {
        this.context?.warn?.(
          `[ReactorProviderService] provider ${requestedProviderId} is not in the registry; cannot resolve a context window for ${requestedModelId}`,
          { providerId: requestedProviderId, modelId: requestedModelId }
        );
      }
    } else {
      this.context?.warn?.(
        "[ReactorProviderService] resolveModelContextLength called without both a model and a provider; " +
          "a limit cannot be resolved authoritatively.",
        { providerId: requestedProviderId, modelId: requestedModelId }
      );
    }

    // Nothing declared. Use the operator's default if configured, else the platform one.
    const configured = Number(process.env[CONFIGURED_CONTEXT_LENGTH_ENV]);
    if (Number.isFinite(configured) && configured > 0) {
      return unresolved("configured-default", configured);
    }

    return unresolved("builtin-default", DEFAULT_CONTEXT_LENGTH);
  }

  /**
   * Resolve the provider a model is registered under.
   *
   * The model registry owns the model→provider relationship — a provider and a
   * model can otherwise be set independently (see `setChatModelProvider`), which
   * lets a conversation declare provider `deepseek` with model
   * `gemini-3.7-flash`. Such a pair matches nothing in the registry, so pricing
   * and any provider-scoped lookup miss silently.
   *
   * `preferredProviderId` is honoured first: when that provider owns the model,
   * it is returned unchanged (the common, already-coherent case). Otherwise the
   * first provider declaring the model wins. Returns `null` when no provider
   * declares it, so the caller can keep its own value rather than guess.
   */
  async resolveProviderForModel(
    modelId?: string,
    preferredProviderId?: string
  ): Promise<string | null> {
    await this.ensureLoaded();

    const requestedModel = modelId ? String(modelId).trim() : null;
    if (!requestedModel) return null;

    const preferred = preferredProviderId
      ? String(preferredProviderId).trim().toLowerCase()
      : null;

    // Preferred provider first: if it owns the model, that is the answer and no
    // reconciliation is needed.
    if (preferred) {
      const declared = await this.getProvider(preferred);
      if (declared?.models?.some((m) => m.id === requestedModel)) {
        return String(declared.id ?? preferred).toLowerCase();
      }
    }

    // Otherwise the first provider that declares the model.
    for (const provider of this.providers.values()) {
      if (provider?.models?.some((m) => m.id === requestedModel)) {
        return String(provider.id).toLowerCase();
      }
    }

    return null;
  }

  /** The current user as the subset the auth code reads and writes. */
  private currentUser(): AuthenticationOwner | null {
    return (this.context?.user as unknown as AuthenticationOwner | undefined) ?? null;
  }

  /** The current user's id as a string, or null when there is no user. */
  private currentUserId(): string | null {
    const id = this.currentUser()?._id;
    return id ? id.toString() : null;
  }

  private requireUserId(): string {
    const userId = this.currentUserId();
    if (!userId) throw new Error("Authentication required");
    return userId;
  }

  /**
   * Loads a user document by id for a token refresh. The access-token closure
   * outlives the request that created it, so it must not rely on the request's
   * (possibly stale) `context.user`; that is only the fallback when the user
   * service is unavailable.
   */
  private async loadUserById(userId: string): Promise<AuthenticationOwner | null> {
    try {
      const userService = this.context?.getService?.<Reactory.Service.IReactoryUserService>("core.UserService@1.0.0");
      const found = await userService?.findUserById?.(userId);
      if (found) return found as unknown as AuthenticationOwner;
    } catch (err) {
      this.context?.warn?.(
        `[ReactorProviderService] could not load user ${userId} to renew a provider sign-in: ${(err as Error)?.message}`
      );
    }
    const current = this.currentUser();
    return current && current._id?.toString() === userId ? current : null;
  }

  /** The provider as a device-flow provider, or a readable error. */
  private async requireDeviceAuthProvider(providerId: string): Promise<DeviceAuthProvider> {
    const provider = await this.getProvider(providerId);
    if (!provider) throw new ProviderSignInError(`Provider '${providerId}' was not found.`);
    if (normalizeAuthMethod(provider.authMethod) !== "OAUTH_DEVICE") {
      throw new ProviderSignInError(`${provider.name} does not use sign-in. Save its credentials instead.`);
    }
    if (!provider.oauth?.issuer || !provider.oauth.clientId) {
      throw new ProviderSignInError(
        `${provider.name} has no OAuth settings yet. Ask an administrator to set its issuer, client id and scopes.`
      );
    }
    return { id: provider.id, name: provider.name, oauth: provider.oauth };
  }

  /**
   * Builds the auth status of one provider for the current user.
   *
   * API_KEY / NONE: the non-secret echo (endpoint, organization, maskedKeyHint,
   * fieldValues) and the names of stored secrets (storedSecretFields), derived
   * from the decrypted stored credentials. No secret value is returned.
   *
   * OAUTH_DEVICE: whether the user is signed in, as whom, and until when.
   * `configured` is the same as `signedIn`; app defaults never apply.
   */
  private buildAuthStatus(
    providerId: string,
    provider: ProviderConfig | undefined,
    userAuth: StoredAuthEntry | undefined,
    appAuth: StoredAuthEntry | undefined
  ): ReactorProviderAuthStatus {
    const authMethod = normalizeAuthMethod(provider?.authMethod);

    if (authMethod === "OAUTH_DEVICE") {
      const stored = readStoredSignIn(this.currentUser(), providerId);
      const signedIn =
        !!stored?.refreshToken && (!stored.refreshExpiresAt || stored.refreshExpiresAt > Date.now());
      return {
        provider: providerId,
        authMethod,
        configured: signedIn,
        isDefault: signedIn && stored?.isDefault === true,
        isAppDefault: false,
        source: signedIn ? "oauth" : "none",
        storedSecretFields: [],
        fieldValues: null,
        signedIn,
        signedInAs: signedIn ? stored?.signedInAs ?? null : null,
        sessionExpiresAt: signedIn && stored?.refreshExpiresAt ? new Date(stored.refreshExpiresAt) : null,
        signInSupported: true,
      };
    }

    if (authMethod === "AWS_SIGV4") {
      // Nothing for a user to enter or store: the server's AWS credentials apply. When those
      // come from an SSO profile, report whether the server holds a usable SSO sign-in, which
      // an administrator can renew from Reactory (`startProviderSignIn`).
      const session = resolveAwsSsoSession(provider?.aws?.profile);
      const sso = session ? readAwsSsoTokenStatus(session) : null;
      return {
        provider: providerId,
        authMethod,
        configured: true,
        isDefault: userAuth?.props?.isDefault === true,
        isAppDefault: false,
        source: "aws",
        storedSecretFields: [],
        fieldValues: null,
        signedIn: sso?.signedIn ?? false,
        signedInAs: null,
        // A refresh token renews the access token until the Identity Center session ends,
        // which the cache does not record; only a sign-in without one has a known end.
        sessionExpiresAt: sso?.signedIn && !sso.refreshable ? sso.accessTokenExpiresAt ?? null : null,
        signInSupported: !!session,
      };
    }

    let endpoint: string | undefined;
    let organization: string | undefined;
    let maskedKeyHint: string | undefined;
    let fieldValues: Record<string, unknown> | null = null;
    const storedSecretFields: string[] = [];

    const raw = plainProps(userAuth?.props);
    if (raw) {
      try {
        const decrypted = decryptCredentials(raw);
        fieldValues = {};
        for (const [name, value] of Object.entries(decrypted)) {
          if (NON_CREDENTIAL_KEYS.has(name) || OAUTH_STORAGE_KEYS.has(name) || isBlank(value)) continue;
          if (isSecretCredentialField(name)) {
            if (typeof value === "string") storedSecretFields.push(name);
          } else {
            fieldValues[name] = value;
          }
        }
        endpoint = typeof decrypted.endpoint === "string" ? decrypted.endpoint : undefined;
        organization = typeof decrypted.organization === "string" ? decrypted.organization : undefined;
        maskedKeyHint = typeof decrypted.apiKey === "string" ? maskKey(decrypted.apiKey) : undefined;
      } catch (err) {
        this.context.error?.(`Failed to decrypt user credentials for ${providerId}`, err);
      }
    }

    const isDefault = !!(userAuth?.props?.isDefault === true);
    const isAppDefault = !!appAuth?.enabled;

    return {
      provider: providerId,
      authMethod,
      configured: !!userAuth,
      isDefault,
      isAppDefault,
      source: userAuth
        ? "user"
        : appAuth?.enabled
          ? "app"
          : provider?.status?.available
            ? "environment"
            : "none",
      endpoint,
      organization,
      maskedKeyHint,
      storedSecretFields,
      signInSupported: false,
      fieldValues,
      signedIn: false,
      signedInAs: null,
      sessionExpiresAt: null,
    };
  }

  private findUserAuth(providerId: string): StoredAuthEntry | undefined {
    const authKey = `${AUTH_KEY_PREFIX}${providerId}`;
    const userAuths = (this.currentUser()?.authentications || []) as StoredAuthEntry[];
    return userAuths.find((a) => a.provider === authKey);
  }

  private findAppAuth(providerId: string): StoredAuthEntry | undefined {
    const authKey = `${AUTH_KEY_PREFIX}${providerId}`;
    const partner = this.context?.partner as unknown as { auth_config?: StoredAuthEntry[] } | undefined;
    return (partner?.auth_config || []).find((a) => a.provider === authKey);
  }

  /**
   * Returns the auth status for each provider for the current user, plus a
   * non-secret echo (endpoint, organization, maskedKeyHint, fieldValues) and
   * the names of stored secrets for providers the user has configured. The
   * echo is derived server-side from the decrypted credentials, so no secret
   * reaches the client. OAUTH_DEVICE providers report the sign-in instead.
   */
  async getUserProviderAuth(): Promise<ReactorProviderAuthStatus[]> {
    const providers = await this.getUsableProviders();
    return providers.map((provider) =>
      this.buildAuthStatus(provider.id, provider, this.findUserAuth(provider.id), this.findAppAuth(provider.id))
    );
  }

  /**
   * Whether the current user may keep their own key for a provider. Administrators set
   * the app-wide key instead; they need the role too to keep a key of their own.
   */
  canStoreUserProviderKey(): boolean {
    try {
      return this.context?.hasRole?.(AI_ALLOW_PROVIDER_USER_KEY_ROLE) === true;
    } catch {
      // The anonymous fallback user's hasRole throws.
      return false;
    }
  }

  /**
   * The app-wide (partner.auth_config) credential status of a provider, for the admin
   * provider screen: which secrets are stored, the non-secret values and a masked key
   * hint. Never a secret value. ADMIN only.
   */
  async getAppProviderAuth(providerId: string): Promise<ReactorProviderAuthStatus> {
    if (!(this.context.hasRole?.("ADMIN") ?? false)) {
      throw new Error("Only ADMIN users can read the app-wide provider credentials");
    }
    const provider = await this.getProvider(providerId);
    const appAuth = this.findAppAuth(providerId);
    // The app entry keeps its values under `properties`; buildAuthStatus reads `props`.
    // Read the same way as a user entry: the same echo, and nothing secret.
    const asEntry: StoredAuthEntry | undefined = appAuth ? { ...appAuth, props: appAuth.properties } : undefined;
    const status = this.buildAuthStatus(providerId, provider, asEntry, appAuth);
    return {
      ...status,
      configured: !!appAuth?.enabled,
      isDefault: false,
      isAppDefault: !!appAuth?.enabled,
      source: appAuth?.enabled ? "app" : "none",
    };
  }

  /**
   * Saves provider auth credentials for the current user. Encrypts sensitive
   * values, writes to user.authentications[ai-provider:<id>], and — when
   * setAsAccountDefault is true — clears isDefault on every other ai-provider:*
   * auth the user holds so only one provider is flagged as default at a time.
   *
   * When setAsAppDefault is true (ADMIN only) the credentials are the app-wide ones
   * and are written to partner.auth_config only. They are not also stored on the
   * administrator's account: a user's key wins over the app key, so a copy there would
   * keep the administrator on that copy after the app key changes.
   *
   * Keeping a key of one's own needs the AI_ALLOW_PROVIDER_USER_KEY role.
   *
   * A secret field that is omitted or blank keeps its stored value, so a user
   * can change only the endpoint. OAUTH_DEVICE providers take no credentials
   * (users sign in) and can never be an app default.
   */
  async saveProviderAuth(input: {
    providerId: string;
    credentials: Record<string, any>;
    setAsAccountDefault?: boolean;
    setAsAppDefault?: boolean;
  }): Promise<ReactorProviderAuthStatus> {
    const { providerId, setAsAccountDefault = true, setAsAppDefault = false } = input;
    const credentials: Record<string, unknown> = { ...(input.credentials || {}) };
    const authKey = `${AUTH_KEY_PREFIX}${providerId}`;
    const user = this.currentUser();
    if (!user) throw new Error("Authentication required");
    const provider = await this.getProvider(providerId);
    // Credentials for a provider the user may not use would never be used. An app default is
    // set by an administrator for other people, so it needs no access of their own.
    if (provider && !setAsAppDefault) await this.assertProviderAccess(providerId);
    const authMethod = normalizeAuthMethod(provider?.authMethod);
    const providerName = provider?.name || providerId;

    if (authMethod === "OAUTH_DEVICE") {
      if (setAsAppDefault) {
        throw new Error(
          `${providerName} uses per-user sign-in, so it cannot be the app default. Each user signs in with their own account.`
        );
      }
      const hasCredentials = Object.values(credentials).some((value) => !isBlank(value));
      const signedIn = !!readStoredSignIn(this.currentUser(), providerId)?.refreshToken;
      if (hasCredentials || !signedIn) {
        throw new Error(`${providerName} uses sign-in instead of saved credentials. Use Sign in.`);
      }
      // Signed in and no credentials: only the account-default flag changes.
      if (setAsAccountDefault === true) await this.clearOtherAccountDefaults(user, authKey);
      const entry = this.findUserAuth(providerId);
      if (entry?.props) {
        entry.props = { ...(plainProps(entry.props) || {}), isDefault: setAsAccountDefault === true };
        user.markModified?.("authentications");
        await user.save();
      }
      return this.buildAuthStatus(providerId, provider, this.findUserAuth(providerId), undefined);
    }

    if (authMethod === "AWS_SIGV4") {
      if (setAsAppDefault) {
        throw new Error(`${providerName} uses the server's AWS credentials, so there is nothing to set as the app default.`);
      }
      if (Object.values(credentials).some((value) => !isBlank(value))) {
        throw new Error(
          `${providerName} uses the server's AWS credentials; it does not take keys. Ask an administrator to set its AWS region, profile or role.`
        );
      }
      // Only the account-default flag is stored.
      if (setAsAccountDefault === true) await this.clearOtherAccountDefaults(user, authKey);
      await user.setAuthentication({
        provider: authKey,
        props: { authMethod: "AWS_SIGV4", isDefault: setAsAccountDefault === true },
        lastLogin: new Date(),
      });
      return this.buildAuthStatus(providerId, provider, this.findUserAuth(providerId), undefined);
    }

    // Keep stored secrets the request leaves blank: from the app entry for an app-wide
    // save, else from the user's own entry.
    if (setAsAppDefault) {
      if (!(this.context.hasRole?.("ADMIN") ?? false)) {
        throw new Error("Only ADMIN users can set app-level provider defaults");
      }
    } else if (!this.canStoreUserProviderKey()) {
      throw new Error(
        `You cannot keep your own key for ${providerName}: that needs the ${AI_ALLOW_PROVIDER_USER_KEY_ROLE} role. ` +
          "Ask an administrator to set the key for everyone in this app, or to give you the role."
      );
    }
    const existingEntry = setAsAppDefault ? this.findAppAuth(providerId) : this.findUserAuth(providerId);
    const existingRaw = plainProps(setAsAppDefault ? existingEntry?.properties : existingEntry?.props);
    let existing: Record<string, unknown> = {};
    if (existingRaw) {
      try {
        existing = decryptCredentials(existingRaw);
      } catch (err) {
        this.context.error?.(`Failed to decrypt user credentials for ${providerId}`, err);
      }
    }
    const secretNames = new Set<string>([
      ...deriveCredentialFields(provider ?? {}).filter((field) => field.secret).map((field) => field.name),
      ...Object.keys(credentials).filter(isSecretCredentialField),
      ...Object.keys(existing).filter((name) => !OAUTH_STORAGE_KEYS.has(name) && isSecretCredentialField(name)),
    ]);
    for (const name of secretNames) {
      if (isBlank(credentials[name]) && typeof existing[name] === "string" && existing[name]) {
        credentials[name] = existing[name];
      } else if (isBlank(credentials[name])) {
        delete credentials[name];
      }
    }

    const encrypted = encryptCredentials(credentials);

    if (setAsAppDefault) {
      // App-wide only: see the method comment. ADMIN was checked above.
      const partner = this.context.partner as any;
      if (!partner) throw new Error("There is no application to store the app-wide key on.");
      const existingConfigs: any[] = partner.auth_config || [];
      const existingIdx = existingConfigs.findIndex((c: any) => c.provider === authKey);
      const authConfigEntry = { provider: authKey, enabled: true, properties: encrypted };
      if (existingIdx >= 0) {
        existingConfigs[existingIdx] = authConfigEntry;
      } else {
        existingConfigs.push(authConfigEntry);
      }
      partner.auth_config = existingConfigs;
      partner.markModified?.("auth_config");
      await partner.save();
      await this.removeCopyOfAppKey(user, providerId, existing);
      return this.getAppProviderAuth(providerId);
    }

    // An entry left by an OAuth sign-in (the provider was switched to API keys)
    // must not be merged into: it would keep the tokens. An AWS_SIGV4 entry holds
    // only flags and is replaced the same way.
    if (existing.authMethod === "OAUTH_DEVICE" || existing.authMethod === "AWS_SIGV4") {
      await user.removeAuthentication(authKey);
    }

    if (setAsAccountDefault !== undefined) {
      encrypted.isDefault = setAsAccountDefault === true;
    }

    // Clear isDefault on every other ai-provider:* auth the user holds so only
    // one provider can be the user's default at a time.
    if (setAsAccountDefault === true) {
      await this.clearOtherAccountDefaults(user, authKey);
    }

    await user.setAuthentication({
      provider: authKey,
      props: encrypted,
      lastLogin: new Date(),
    });

    const status = this.buildAuthStatus(providerId, provider, this.findUserAuth(providerId), this.findAppAuth(providerId));
    return {
      ...status,
      configured: true,
      isDefault: setAsAccountDefault !== false,
      source: "user",
    };
  }

  /** Clears isDefault on every ai-provider:* auth except `keepAuthKey`. */
  private async clearOtherAccountDefaults(user: AuthenticationOwner, keepAuthKey: string): Promise<void> {
    if (!Array.isArray(user?.authentications)) return;
    let mutated = false;
    for (const auth of user.authentications) {
      if (auth.provider?.startsWith?.(AUTH_KEY_PREFIX) && auth.provider !== keepAuthKey) {
        if (auth.props?.isDefault === true) {
          auth.props = { ...(plainProps(auth.props) || {}), isDefault: false };
          mutated = true;
        }
      }
    }
    if (mutated) {
      await user.save();
    }
  }

  /**
   * Removes provider auth credentials for the current user. For an
   * OAUTH_DEVICE provider this is a sign-out: the refresh token is revoked
   * (best effort) and the cached tokens are dropped.
   */
  async removeProviderAuth(providerId: string): Promise<boolean> {
    const provider = await this.getProvider(providerId);
    if (normalizeAuthMethod(provider?.authMethod) === "OAUTH_DEVICE") {
      return this.signOutProvider(providerId);
    }
    const authKey = `${AUTH_KEY_PREFIX}${providerId}`;
    await this.currentUser()?.removeAuthentication(authKey);
    return true;
  }

  /**
   * Saving an app key used to store the same credentials on the administrator's own account, where
   * they win over the app key. Removes that copy when the app key is saved again. Credentials that
   * differ from the previous app key are the administrator's own and stay.
   */
  private async removeCopyOfAppKey(user: any, providerId: string, previousAppKey: Record<string, unknown>): Promise<void> {
    const own = plainProps(this.findUserAuth(providerId)?.props);
    if (!own || Object.keys(previousAppKey).length === 0) return;
    const canonical = ({ isDefault: _isDefault, ...credentials }: Record<string, unknown>) =>
      JSON.stringify(Object.entries(credentials).filter(([, value]) => !isBlank(value)).sort(([a], [b]) => (a < b ? -1 : 1)));
    try {
      if (canonical(decryptCredentials(own)) !== canonical(previousAppKey)) return;
      await user.removeAuthentication(`${AUTH_KEY_PREFIX}${providerId}`);
    } catch (err) {
      // The app key is saved; only this account may keep using the old one.
      this.context.error?.(`Could not remove the copy of the app key for ${providerId}`, err);
    }
  }

  /**
   * Removes the app-wide credentials of a provider (partner.auth_config). Users then
   * fall back to their own key, if they may keep one, or the environment. ADMIN only.
   */
  async removeAppProviderAuth(providerId: string): Promise<boolean> {
    if (!(this.context.hasRole?.("ADMIN") ?? false)) {
      throw new Error("Only ADMIN users can remove the app-wide provider credentials");
    }
    const partner = this.context.partner as any;
    const authKey = `${AUTH_KEY_PREFIX}${providerId}`;
    const configs: any[] = partner?.auth_config || [];
    const remaining = configs.filter((c: any) => c.provider !== authKey);
    if (!partner || remaining.length === configs.length) return false;
    partner.auth_config = remaining;
    partner.markModified?.("auth_config");
    await partner.save();
    return true;
  }

  /**
   * Starts an OAuth device sign-in for the current user. The device code stays
   * on the server; the challenge carries only what the user must see.
   */
  async startProviderSignIn(providerId: string): Promise<ProviderSignInChallenge> {
    const userId = this.requireUserId();
    const config = await this.getProvider(providerId);
    if (config && normalizeAuthMethod(config.authMethod) === "AWS_SIGV4") {
      const session = this.requireAwsSsoSession(config);
      try {
        return await startAwsSsoSignIn({
          key: awsSignInKey(userId, providerId),
          providerId,
          providerName: config.name,
          session,
        });
      } catch (err) {
        throw new ProviderSignInError((err as Error).message);
      }
    }
    const provider = await this.requireDeviceAuthProvider(providerId);
    await this.assertProviderAccess(providerId);
    return startDeviceSignIn({ userId, provider });
  }

  /**
   * The SSO session an administrator may sign in to for an AWS_SIGV4 provider.
   *
   * The sign-in replaces the server's AWS credentials for every user of the provider, so
   * only an administrator may start one.
   */
  private requireAwsSsoSession(provider: ProviderConfig): AwsSsoSession {
    if (!(this.context.hasRole?.("ADMIN") ?? false)) {
      throw new ProviderSignInError(
        `Signing in to AWS for ${provider.name} changes the credentials the server uses for everyone, ` +
          "so only an administrator can do it.",
      );
    }
    const session = resolveAwsSsoSession(provider.aws?.profile);
    if (!session) {
      throw new ProviderSignInError(
        `${provider.name} does not use an AWS SSO profile, so there is nothing to sign in to: ` +
          "the server's own AWS credentials apply.",
      );
    }
    return session;
  }

  /**
   * Polls a pending device sign-in once. On COMPLETE the tokens are stored
   * (encrypted) on the user and the result carries the provider's auth status.
   */
  async pollProviderSignIn(providerId: string): Promise<{
    state: ProviderSignInState;
    message?: string;
    auth?: ReactorProviderAuthStatus;
  }> {
    const userId = this.requireUserId();
    const user = this.currentUser();
    const awsProvider = await this.getProvider(providerId);
    if (awsProvider && normalizeAuthMethod(awsProvider.authMethod) === "AWS_SIGV4") {
      const outcome = await pollAwsSsoSignIn({
        key: awsSignInKey(userId, providerId),
        providerName: awsProvider.name,
        // Cached clients hold the credentials they last resolved: the expired session.
        onSignedIn: clearBedrockRuntimeClients,
      });
      if (outcome.state !== "COMPLETE") return outcome;
      return {
        state: "COMPLETE",
        auth: this.buildAuthStatus(providerId, awsProvider, this.findUserAuth(providerId), undefined),
      };
    }
    let provider: DeviceAuthProvider;
    try {
      provider = await this.requireDeviceAuthProvider(providerId);
    } catch (err) {
      return { state: "ERROR", message: (err as Error).message };
    }
    if (!user) return { state: "ERROR", message: "Authentication required" };

    let outcome: { state: ProviderSignInState; message?: string };
    try {
      outcome = await pollDeviceSignIn({ userId, provider, user });
    } catch (err) {
      // Only the error's name: a storage error message could echo field values.
      this.context?.error?.(
        `[ReactorProviderService] could not complete sign-in to ${providerId}: ${(err as Error)?.name ?? "Error"}`
      );
      if (err instanceof CredentialKeyMissingError) {
        return {
          state: "ERROR",
          message: `Signed in to ${provider.name}, but the server cannot store sign-ins: ` +
            "credential encryption is not configured. An administrator must set REACTORY_CREDENTIAL_KEY.",
        };
      }
      return { state: "ERROR", message: `Signed in to ${provider.name}, but the sign-in could not be saved. Try again.` };
    }
    if (outcome.state !== "COMPLETE") return outcome;

    const config = await this.getProvider(providerId);
    return {
      state: "COMPLETE",
      auth: this.buildAuthStatus(providerId, config, this.findUserAuth(providerId), undefined),
    };
  }

  /**
   * Signs the current user out of a provider: revokes the stored refresh token
   * at the IdP (best effort), removes the stored sign-in and clears the caches.
   */
  async signOutProvider(providerId: string): Promise<boolean> {
    const userId = this.requireUserId();
    const user = this.currentUser();
    if (!user) return false;
    const provider = await this.getProvider(providerId);
    return signOutDeviceSignIn({
      userId,
      provider: { id: providerId, name: provider?.name || providerId, oauth: provider?.oauth },
      user,
    });
  }

  /**
   * OAUTH_DEVICE credentials: only the current user's own sign-in counts.
   * Returns an async key source that yields a current access token per request;
   * the base URL comes from the provider's registry `endpointUrl`.
   */
  private resolveOAuthCredentials(provider: ProviderConfig, sessionOverride?: Record<string, unknown>): ResolvedCredentials {
    if (sessionOverride && hasAnyCredential(sessionOverride)) {
      this.context?.warn?.(
        `[ReactorProviderService] ignored chat-only credentials for ${provider.id}: it uses per-user sign-in`
      );
    }
    const userId = this.currentUserId();
    const stored = readStoredSignIn(this.currentUser(), provider.id);
    if (!userId || !stored?.refreshToken || !provider.oauth?.issuer) {
      return { source: "none" };
    }
    const apiKeyProvider = createAccessTokenProvider({
      userId,
      provider: { id: provider.id, name: provider.name, oauth: provider.oauth },
      loadUser: () => this.loadUserById(userId),
      stored,
    });
    return { source: "oauth", apiKeyProvider, endpoint: undefined };
  }

  /**
   * Resolves provider credentials using priority:
   * sessionOverride > User > App > Persona config > Environment.
   * Decrypts any encrypted values before returning. The sessionOverride is a
   * per-request credential set supplied by the client (e.g. for a single chat
   * session); it is never persisted.
   *
   * OAUTH_DEVICE providers use the current user's sign-in only (source
   * `oauth`): session overrides, app defaults, persona config and the
   * environment never apply to them. AWS_SIGV4 providers resolve to source
   * `aws` with no values: the server's AWS credentials are used.
   */
  async resolveProviderCredentials(
    providerId: string,
    personaConfig?: Record<string, any>,
    sessionOverride?: Record<string, any>
  ): Promise<ResolvedCredentials> {
    const provider = await this.getProvider(providerId);
    if (provider && normalizeAuthMethod(provider.authMethod) === "OAUTH_DEVICE") {
      return this.resolveOAuthCredentials(provider, sessionOverride);
    }
    if (provider && normalizeAuthMethod(provider.authMethod) === "AWS_SIGV4") {
      // The server's AWS credential chain signs the requests (AWSBedrockService);
      // stored keys, chat-only overrides and persona keys never apply.
      return { source: "aws" };
    }

    // 0. Per-request session override (client-supplied, never persisted)
    if (sessionOverride && hasAnyCredential(sessionOverride)) {
      return { ...sessionOverride, source: "session" };
    }

    const authKey = `${AUTH_KEY_PREFIX}${providerId}`;
    const user = this.context.user;

    // 1. Check user-level auth
    const userAuths: any[] = (user as any)?.authentications || [];
    const userAuth = userAuths.find((a: any) => a.provider === authKey);
    if (userAuth?.props) {
      try {
        const decrypted = decryptCredentials(userAuth.props.toObject ? userAuth.props.toObject() : userAuth.props);
        const { isDefault: _isDefault, ...creds } = decrypted;
        void _isDefault;
        return { ...creds, source: "user" };
      } catch (err) {
        this.context.error?.(`Failed to decrypt user credentials for ${providerId}`, err);
      }
    }

    // 2. Check app-level (ReactoryClient) auth
    const partner = this.context.partner;
    const appConfigs: any[] = (partner as any)?.auth_config || [];
    const appAuth = appConfigs.find((a: any) => a.provider === authKey && a.enabled);
    if (appAuth?.properties) {
      try {
        const decrypted = decryptCredentials(
          appAuth.properties.toObject ? appAuth.properties.toObject() : appAuth.properties
        );
        return { ...decrypted, source: "app" };
      } catch (err) {
        this.context.error?.(`Failed to decrypt app credentials for ${providerId}`, err);
      }
    }

    // 3. Check persona config
    if (personaConfig) {
      const { apiKey, apiOrg, apiBaseURL } = personaConfig;
      if (apiKey) {
        return {
          apiKey,
          organization: apiOrg,
          endpoint: apiBaseURL,
          source: "persona",
        };
      }
    }

    // 4. Fall back to environment variables
    if (provider?.credentialEnvVars) {
      const envCreds: Record<string, any> = {};
      let hasAny = false;
      for (const [key, envVar] of Object.entries(provider.credentialEnvVars)) {
        const val = process.env[envVar];
        if (val) {
          envCreds[key] = val;
          hasAny = true;
        }
      }
      if (hasAny) {
        return { ...envCreds, source: "environment" };
      }
    }

    return { source: "none" };
  }

  toString?(includeVersion?: boolean): string {
    return `ReactorProviderService${includeVersion ? "@1.0.0" : ""}`;
  }

  description?: string = "Service for managing AI provider integrations";
  tags?: string[] = ["ai", "llm", "provider"];
  nameSpace: string = "reactor";
  name: string = "Reactor Provider Service";
  version: string = "1.0.0";
}

export default ReactorProviderService;
