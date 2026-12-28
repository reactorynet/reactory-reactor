import * as yaml from 'js-yaml';
import * as fs from 'fs';
import * as path from 'path';
import {
  normalizeAuthMethod,
  normalizeAwsConfig,
  normalizeOAuthConfig,
  type ProviderAuthMethod,
  type ProviderAwsConfig,
  type ProviderOAuthConfig,
} from './provider-auth';

import { normalizePromptCaching, type PromptCachingSettings } from '../../services/reactor/promptCache';

export type { ProviderAuthMethod, ProviderAwsConfig, ProviderOAuthConfig } from './provider-auth';
export { normalizeAuthMethod, normalizeAwsConfig, normalizeOAuthConfig, PROVIDER_AUTH_METHODS } from './provider-auth';

/**
 * Declares which sampling parameters a model accepts. Newer models (e.g. the
 * Anthropic Opus 4.7+/Sonnet 5/Fable 5 family) have removed `temperature`,
 * `top_p`, and `top_k` and return a 400 if any are sent. When a sub-field is
 * omitted the parameter is treated as supported (legacy default), so only
 * models that reject a parameter need to declare it `false`.
 */
export interface ModelSamplingSupport {
  temperature?: boolean;
  topP?: boolean;
  topK?: boolean;
}

/**
 * How a model exposes extended/adaptive thinking.
 * - `adaptive`: send `thinking: {type: "adaptive"}` and control depth via
 *   `output_config.effort`. `budget_tokens` is rejected (400). Used by the
 *   Anthropic Opus 4.6+/Sonnet 4.6+/Fable 5 family.
 * - `budget`: legacy extended thinking — `thinking: {type: "enabled", budget_tokens: N}`
 *   with N < max_tokens. Used by older models (Sonnet 4.5, 3.7 Sonnet, …).
 * - `none`: the model does not support (or should not use) thinking.
 */
export type ModelThinkingMode = "adaptive" | "budget" | "none";

/**
 * Per-model thinking capability. `mode` selects the request shape; `effort`
 * and `display` retain their legacy default meanings. New controls require explicit
 * `supported` and `control` metadata; absent means unknown, not tunable.
 */
export interface ModelThinkingSupport {
  supported?: boolean;
  canDisable?: boolean;
  control?: 'levels' | 'budget' | 'toggle' | 'none';
  levels?: string[];
  budgetMin?: number;
  budgetMax?: number;
  budgetStep?: number;
  supportsAutoBudget?: boolean;
  defaultEnabled?: boolean;
  defaultBudget?: number;

  mode?: ModelThinkingMode;
  /** Adaptive only: thinking depth / token spend. */
  effort?: string;
  /** Adaptive only: `summarized` returns readable reasoning; API default is `omitted` (empty). */
  display?: "summarized" | "omitted";
}

export interface ProviderModelConfig {
  id: string;
  providerId?: string;
  name: string;
  version?: string;
  capabilities: string[];
  contextLength?: number;
  costPerToken?: number;
  inputCostPerToken?: number;
  outputCostPerToken?: number;
  inputCostPerTokenUsdCents?: number | null;
  outputCostPerTokenUsdCents?: number | null;
  /** Prompt tokens read from the provider's cache. Absent: billed as plain input. */
  cacheHitCostPerTokenUsdCents?: number | null;
  /** Prompt tokens not read from the cache. Absent: the input rate. */
  cacheMissCostPerTokenUsdCents?: number | null;
  /** Prompt tokens written to the cache. Absent: 1.25x the input rate. */
  cacheWriteCostPerTokenUsdCents?: number | null;
  rpm?: number | null;
  itpm?: number | null;
  otpm?: number | null;
  maxParallelRequests?: number;
  maxOutputTokens?: number;
  supportsStreaming?: boolean;
  supportedTools?: string[];
  supportedMediaTypes?: string[];
  /**
   * Who may use the model, on top of the provider's `roles`: a user holding any one of
   * these. Absent or empty adds no limit.
   */
  roles?: string[];
  /** Persisted enable flag. Only present for DB-backed providers. */
  isEnabled?: boolean;
  /** Display/sort ordering within a provider. Only present for DB-backed providers. */
  sortOrder?: number;
  /**
   * Per-model sampling capability overrides. Absent → all sampling params
   * supported. See {@link resolveSamplingSupport} for how this is read.
   */
  sampling?: ModelSamplingSupport;
  /**
   * Per-model thinking capability. Absent → `mode: "none"`.
   * See {@link resolveThinkingSupport} for how this is read.
   */
  thinking?: ModelThinkingSupport;
  /** Prompt caching for this model; wins over the provider's setting, field by field. */
  promptCaching?: PromptCachingSettings | null;
}

export interface ProviderStatusConfig {
  available: boolean;
  lastChecked: Date;
  uptime: number;
  responseTime: number;
  errorRate: number;
  quotaRemaining?: number;
}

export interface ProviderConfig {
  id: string;
  name: string;
  /** Free-form description. Only present for DB-backed providers. */
  description?: string;
  /**
   * Provider integration type (e.g. `openai`, `azure-openai`). Distinct from the
   * display name and, for DB-backed providers, stored on the entity. Falls back to
   * the id when absent.
   */
  providerType?: string;
  endpointUrl?: string;
  apiVersion?: string;
  models: ProviderModelConfig[];
  defaultModel?: string;
  status: ProviderStatusConfig;
  capabilities: string[];
  credentialRequirements?: string[];
  credentialEnvVars?: Record<string, string>;
  authComponentFqn?: string;
  /** Who may use the provider: a user holding any one of these. `USER` means no limit. */
  roles?: string[];
  /** Persisted enable flag. Only present for DB-backed providers. */
  isEnabled?: boolean;
  /** How users authenticate. Absent means `API_KEY`. */
  authMethod?: ProviderAuthMethod;
  /** OAuth client settings; used only when `authMethod` is `OAUTH_DEVICE`. */
  oauth?: ProviderOAuthConfig;
  /** AWS settings (region, profile, role); used only when `authMethod` is `AWS_SIGV4`. */
  aws?: ProviderAwsConfig;
  /** Prompt caching for every model of the provider. Absent: decided per model. */
  promptCaching?: PromptCachingSettings | null;
  rateLimits?: {
    requestsPerMinute?: number;
    tokensPerMinute?: number;
    concurrentRequests?: number;
  };
}

interface ProviderYamlRoot {
  providers: ProviderYamlEntry[];
}

interface ProviderYamlEntry {
  id: string;
  name: string;
  /** Integration type (e.g. `openai`); flows to `ProviderConfig.providerType`. */
  providerType?: unknown;
  endpointUrl?: string;
  apiVersion?: string;
  defaultModel?: string;
  capabilities?: string[];
  credentialRequirements?: string[];
  credentialEnvVars?: Record<string, string>;
  authComponentFqn?: string;
  roles?: string[];
  /** `API_KEY` (default), `OAUTH_DEVICE`, `NONE` or `AWS_SIGV4`. */
  authMethod?: unknown;
  /** OAuth client settings: `{ issuer, clientId, scopes, audience? }`. */
  oauth?: unknown;
  /** AWS settings: `{ region, profile?, roleArn?, roleSessionName? }`. */
  aws?: unknown;
  /** Prompt caching: `{ mode?, ttl?, anchors? }` or `off`. */
  promptCaching?: unknown;
  models?: ProviderModelConfig[];
}

/**
 * Interpolates environment variables in string values.
 * Supports ${VAR_NAME} and ${VAR_NAME:-default} syntax.
 */
function interpolateEnvVars(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{([^}]+)\}/g, (_match, envExpr: string) => {
      const [varName, defaultValue] = envExpr.split(':-');
      return process.env[varName.trim()] || defaultValue?.trim() || '';
    });
  }
  if (Array.isArray(value)) {
    return value.map(interpolateEnvVars);
  }
  if (typeof value === 'object' && value !== null) {
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      result[k] = interpolateEnvVars(v);
    }
    return result;
  }
  return value;
}

/**
 * Determines provider availability based on configured credential env vars.
 */
function resolveAvailability(entry: ProviderYamlEntry): boolean {
  if (!entry.credentialEnvVars) return false;
  // Provider is available if at least one credential env var is set and non-empty
  return Object.values(entry.credentialEnvVars).some(
    envVar => !!process.env[envVar]?.trim()
  );
}

/**
 * Converts a raw YAML provider entry into a typed ProviderConfig.
 */
function toProviderConfig(entry: ProviderYamlEntry): ProviderConfig {
  const models: ProviderModelConfig[] = (entry.models || []).map(m => ({
    ...m,
    providerId: entry.id,
    ...(m.promptCaching !== undefined ? { promptCaching: normalizePromptCaching(m.promptCaching) } : {}),
  }));

  const providerType =
    typeof entry.providerType === 'string' && entry.providerType.trim()
      ? entry.providerType.trim()
      : undefined;

  const authMethod = normalizeAuthMethod(entry.authMethod);
  const oauth = normalizeOAuthConfig(entry.oauth);
  const aws = normalizeAwsConfig(entry.aws);
  const promptCaching = normalizePromptCaching(entry.promptCaching);

  return {
    id: entry.id,
    name: entry.name,
    ...(providerType ? { providerType } : {}),
    authMethod,
    ...(oauth ? { oauth } : {}),
    ...(aws ? { aws } : {}),
    ...(promptCaching ? { promptCaching } : {}),
    endpointUrl: entry.endpointUrl,
    apiVersion: entry.apiVersion,
    models,
    defaultModel: entry.defaultModel,
    capabilities: entry.capabilities || [],
    credentialRequirements: entry.credentialRequirements || [],
    credentialEnvVars: entry.credentialEnvVars,
    authComponentFqn: entry.authComponentFqn,
    roles: entry?.roles || ['USER'], // default to adding user role if not specified
    // TODO: add realtime status checks for availability, uptime, response time, error rate, etc.
    status: {
      // A sign-in provider has no server credentials to probe: each user signs in.
      // An AWS provider uses the server's AWS credential chain, which can only be
      // proven by calling AWS (the connection test does); a region means it is set up.
      available:
        authMethod === 'OAUTH_DEVICE' ||
        (authMethod === 'AWS_SIGV4' && !!aws?.region) ||
        resolveAvailability(entry),
      lastChecked: new Date(),
      uptime: 99.9,
      responseTime: 350,
      errorRate: 0.1,
    },
  };
}

/**
 * Loads provider configs from the default providers.yaml file co-located
 * with this module, with environment variable interpolation.
 * Optionally loads user-specific providers from ~/.reactor/providers.yaml.
 */
export function loadProviders(yamlPath?: string): ProviderConfig[] {
  const defaultFilePath = yamlPath || path.join(__dirname, 'providers.yaml');
  const userFilePath = path.join(process.env.HOME || '/', '.reactor', 'providers.yaml');

  // Load default providers
  const defaultRaw = fs.readFileSync(defaultFilePath, 'utf8');
  const defaultInterpolated = interpolateEnvVars(yaml.load(defaultRaw)) as ProviderYamlRoot;

  // Load user providers if they exist
  let userProviders: ProviderYamlEntry[] = [];
  try {
    if (fs.existsSync(userFilePath)) {
      const userRaw = fs.readFileSync(userFilePath, 'utf8');
      const userInterpolated = interpolateEnvVars(yaml.load(userRaw)) as ProviderYamlRoot;
      userProviders = userInterpolated.providers || [];
    }
  } catch (error) {
    // If user file cannot be read, continue with just default providers
    console.info(`Info: User provider file does not exist ${userFilePath} - ${error}`);
  }

  // Combine default providers with user providers
  const allProviders = [...(defaultInterpolated.providers || []), ...userProviders];

  // Remove duplicates (user providers take precedence)
  const providerMap = new Map<string, ProviderYamlEntry>();
  allProviders.forEach(provider => {
    providerMap.set(provider.id, provider);
  });

  // Convert to ProviderConfig
  return Array.from(providerMap.values()).map(toProviderConfig);
}

/**
 * Returns an individual model's config by model ID, searching across providers.
 */
export function findModelById(
  providers: ProviderConfig[],
  modelId: string
): { provider: ProviderConfig; model: ProviderModelConfig } | null {
  for (const provider of providers) {
    const model = provider.models.find(m => m.id === modelId);
    if (model) return { provider, model };
  }
  return null;
}

/**
 * Returns all models from a given provider that are compatible with a set
 * of required capabilities. A model is compatible if its capabilities
 * include at least all of the required capabilities.
 */
export function getCompatibleModels(
  providers: ProviderConfig[],
  requiredCapabilities: string[]
): { provider: ProviderConfig; model: ProviderModelConfig }[] {
  const results: { provider: ProviderConfig; model: ProviderModelConfig }[] = [];
  for (const provider of providers) {
    for (const model of provider.models) {
      const hasAll = requiredCapabilities.every(
        cap => model.capabilities.includes(cap)
      );
      if (hasAll) {
        results.push({ provider, model });
      }
    }
  }
  return results;
}

/**
 * Resolves a model's sampling support into a fully-populated set of booleans.
 * A missing `sampling` block, or a missing sub-field within it, defaults to
 * `true` (supported) — preserving legacy behaviour for models that haven't
 * declared overrides. Providers/models that reject a sampling parameter should
 * set it to `false` in providers.yaml so callers can guard before sending it.
 */
export function resolveSamplingSupport(
  model?: ProviderModelConfig | null
): Required<ModelSamplingSupport> {
  const s = model?.sampling;
  return {
    temperature: s?.temperature !== false,
    topP: s?.topP !== false,
    topK: s?.topK !== false,
  };
}

/**
 * Capabilities that mean a model actually consumes a context window. Image, video,
 * audio and embedding models legitimately declare no `contextLength`, so the check
 * keys off capability rather than the mere absence of the field.
 */
const CONTEXT_BEARING_CAPABILITIES = ["text-generation", "reasoning"];

export interface ModelContextLengthGap {
  providerId: string;
  modelId: string;
  modelName: string;
}

/**
 * Report models that consume a context window but declare no `contextLength`.
 *
 * `contextLength` is optional in the registry. A model without one silently falls
 * back to an *invented* window (see `ReactorProviderService.resolveModelContextLength`),
 * and a silent invention is how a conversation can sit at a cap that matches no
 * model at all. Surfacing the gap at load time moves that discovery from a refused
 * tool call to a log line.
 *
 * Deliberately non-fatal: a deployment must still boot with an incomplete registry.
 *
 * @param providers - The merged registry (module YAML + user YAML + DB entities).
 */
export function findMissingContextLengths(
  providers: ProviderConfig[]
): ModelContextLengthGap[] {
  const gaps: ModelContextLengthGap[] = [];

  for (const provider of providers) {
    for (const model of provider.models || []) {
      const capabilities = model.capabilities || [];
      const consumesContext = capabilities.some((capability) =>
        CONTEXT_BEARING_CAPABILITIES.includes(capability)
      );

      if (consumesContext && !(model.contextLength && model.contextLength > 0)) {
        gaps.push({ providerId: provider.id, modelId: model.id, modelName: model.name });
      }
    }
  }

  return gaps;
}

/**
 * Resolves a model's thinking support. A missing `thinking` block defaults to
 * `mode: "none"` (no thinking) — the safe default, since thinking is opt-in and
 * an unsupported request shape (e.g. `budget_tokens` on an adaptive-only model)
 * returns a 400. Models that support thinking declare it in providers.yaml.
 */
export function resolveThinkingSupport(
  model?: ProviderModelConfig | null
): {
  mode: ModelThinkingMode;
  effort?: ModelThinkingSupport["effort"];
  display?: ModelThinkingSupport["display"];
} {
  const t = model?.thinking;
  return {
    mode: t?.mode ?? "none",
    effort: t?.effort,
    display: t?.display,
  };
}
