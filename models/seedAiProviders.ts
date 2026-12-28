import { DataSource } from 'typeorm';
import { loadProviders, ProviderConfig, ProviderModelConfig } from '../ai/providers/provider-loader';
import { normalizeAuthMethod, normalizeAwsConfig, normalizeOAuthConfig } from '../ai/providers/provider-auth';
import { normalizeAccessRoles, OPEN_ROLE } from '../services/reactor/providerAccess';
import ReactoryAiProvider from './ReactoryAiProvider';
import ReactoryAiModel from './ReactoryAiModel';

export interface SeedAiProvidersResult {
  /** Overwrite: providers written from YAML. Additive: providers in the table afterwards. */
  providersCount: number;
  /** Overwrite: models written from YAML. Additive: models in the table afterwards. */
  modelsCount: number;
  /** Providers that did not exist and were inserted. */
  providersAdded: number;
  /** Models that did not exist and were inserted. */
  modelsAdded: number;
}

/** Postgres unique_violation: another instance inserted the same row first. */
const isUniqueViolation = (err: unknown): boolean =>
  (err as { code?: string; driverError?: { code?: string } })?.code === '23505' ||
  (err as { driverError?: { code?: string } })?.driverError?.code === '23505';

/**
 * Roles from YAML, cleaned. A name that is not a role name is kept as written: no user can
 * hold it, so a typo keeps the provider closed instead of opening it to everyone.
 */
function rolesFromYaml(roles: string[] | undefined, fallback: string[]): string[] {
  if (!Array.isArray(roles) || roles.length === 0) return fallback;
  try {
    return normalizeAccessRoles(roles);
  } catch {
    return roles.map((role) => `${role}`);
  }
}

/** Who may use a new provider. Only for a row being inserted; see `seedAiProviders`. */
function applyProviderAccess(provider: ReactoryAiProvider, p: ProviderConfig): void {
  provider.roles = rolesFromYaml(p.roles, [OPEN_ROLE]);
  provider.isEnabled = true;
}

function applyProviderFields(provider: ReactoryAiProvider, p: ProviderConfig): void {
  provider.name = p.name;
  provider.description = `${p.name} AI Provider`;
  provider.providerType = p.providerType || p.id.toLowerCase();
  provider.endpointUrl = p.endpointUrl;
  provider.apiVersion = p.apiVersion;
  provider.authComponentFqn = p.authComponentFqn;
  provider.defaultModelId = p.defaultModel;
  provider.credentialRequirements = p.credentialRequirements || [];
  provider.credentialEnvVars = p.credentialEnvVars || {};
  provider.authMethod = normalizeAuthMethod(p.authMethod);
  provider.oauthConfig = normalizeOAuthConfig(p.oauth) ?? null;
  provider.awsConfig = normalizeAwsConfig(p.aws) ?? null;
  // As with cache rates, a sync does not erase a setting the YAML has no value for.
  provider.promptCaching = p.promptCaching ?? undefined;
  provider.capabilities = p.capabilities || [];
  provider.rateLimits = p.rateLimits;
  provider.status = p.status || {
    available: false,
    uptime: 99.9,
    responseTime: 350,
    errorRate: 0.1,
  };
  provider.isSystem = true;
}

function applyModelFields(model: ReactoryAiModel, m: ProviderModelConfig, sortOrder: number): void {
  model.name = m.name;
  model.version = m.version;
  model.contextLength = m.contextLength;
  model.capabilities = m.capabilities || [];
  model.supportsStreaming = m.supportsStreaming !== false;
  model.supportedTools = m.supportedTools || ['function-calling'];
  model.supportedMediaTypes = m.supportedMediaTypes || ['text'];
  model.inputCostPerTokenUsdCents = m.inputCostPerTokenUsdCents ?? undefined;
  model.outputCostPerTokenUsdCents = m.outputCostPerTokenUsdCents ?? undefined;
  // Undefined leaves a stored rate alone, so a sync does not erase cache rates
  // an administrator set for a model the YAML has none for.
  model.cacheHitCostPerTokenUsdCents = m.cacheHitCostPerTokenUsdCents ?? undefined;
  model.cacheMissCostPerTokenUsdCents = m.cacheMissCostPerTokenUsdCents ?? undefined;
  model.cacheWriteCostPerTokenUsdCents = m.cacheWriteCostPerTokenUsdCents ?? undefined;
  model.costPerToken = m.costPerToken ?? undefined;
  model.rpm = m.rpm ?? undefined;
  model.itpm = m.itpm ?? undefined;
  model.otpm = m.otpm ?? undefined;
  model.maxParallelRequests = m.maxParallelRequests ?? undefined;
  model.samplingConfig = m.sampling;
  model.thinkingConfig = m.thinking;
  model.promptCaching = m.promptCaching ?? undefined;
  model.sortOrder = sortOrder;
}

function newModel(providerId: string, m: ProviderModelConfig, sortOrder: number): ReactoryAiModel {
  const model = new ReactoryAiModel();
  model.providerId = providerId;
  model.modelKey = m.id;
  applyModelFields(model, m, sortOrder);
  model.roles = rolesFromYaml(m.roles, []);
  model.isEnabled = true;
  return model;
}

/**
 * Seeds AI providers and models from providers.yaml (the module's file plus
 * ~/.reactor/providers.yaml) into PostgreSQL.
 *
 * overwrite = false (startup, the default) is additive: any provider or model
 * (matched on providerId + modelKey) missing from the database is inserted, and
 * rows that already exist are left exactly as they are, so admin edits survive.
 * Nothing is ever deleted. A shipped model an admin deleted comes back on the
 * next start; disable it instead to keep it out of use.
 *
 * overwrite = true (the admin "Sync YAML" action) upserts every provider and
 * model in the YAML, replacing the stored fields with the YAML values, except who may
 * use them: `isEnabled` and `roles` of an existing row are an administrator's decision and
 * are never changed here. The sync used to reset both, which turned a disabled provider
 * back on and opened a limited one to everyone. YAML roles apply when a row is inserted.
 */
export async function seedAiProviders(
  dataSource: DataSource,
  overwrite: boolean = false
): Promise<SeedAiProvidersResult> {
  const yamlProviders: ProviderConfig[] = loadProviders();
  return overwrite
    ? overwriteFromYaml(dataSource, yamlProviders)
    : addMissingFromYaml(dataSource, yamlProviders);
}

async function addMissingFromYaml(
  dataSource: DataSource,
  yamlProviders: ProviderConfig[]
): Promise<SeedAiProvidersResult> {
  const providerRepo = dataSource.getRepository(ReactoryAiProvider);
  const modelRepo = dataSource.getRepository(ReactoryAiModel);

  const existingProviders = await providerRepo.find({ select: { id: true } });
  const providerIds = new Set(existingProviders.map((p) => p.id));

  const existingModels = await modelRepo.find({
    select: { providerId: true, modelKey: true, sortOrder: true },
  });
  const modelKeys = new Map<string, Set<string>>();
  const maxSortOrder = new Map<string, number>();
  for (const m of existingModels) {
    if (!modelKeys.has(m.providerId)) modelKeys.set(m.providerId, new Set());
    modelKeys.get(m.providerId)!.add(m.modelKey);
    maxSortOrder.set(m.providerId, Math.max(maxSortOrder.get(m.providerId) ?? -1, m.sortOrder ?? 0));
  }

  let providersAdded = 0;
  let modelsAdded = 0;

  for (const p of yamlProviders) {
    if (!providerIds.has(p.id)) {
      const provider = new ReactoryAiProvider();
      provider.id = p.id;
      applyProviderFields(provider, p);
      applyProviderAccess(provider, p);
      try {
        await providerRepo.save(provider);
        providerIds.add(p.id);
        providersAdded++;
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
      }
    }

    // New models go after the provider's existing ones so admin ordering holds.
    const known = modelKeys.get(p.id) ?? new Set<string>();
    let sortOrder = (maxSortOrder.get(p.id) ?? -1) + 1;
    for (const m of p.models || []) {
      if (known.has(m.id)) continue;
      try {
        await modelRepo.save(newModel(p.id, m, sortOrder++));
        known.add(m.id);
        modelsAdded++;
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
      }
    }
  }

  return {
    providersCount: existingProviders.length + providersAdded,
    modelsCount: existingModels.length + modelsAdded,
    providersAdded,
    modelsAdded,
  };
}

async function overwriteFromYaml(
  dataSource: DataSource,
  yamlProviders: ProviderConfig[]
): Promise<SeedAiProvidersResult> {
  const providerRepo = dataSource.getRepository(ReactoryAiProvider);
  const modelRepo = dataSource.getRepository(ReactoryAiModel);

  let totalProviders = 0;
  let totalModels = 0;
  let providersAdded = 0;
  let modelsAdded = 0;

  for (const p of yamlProviders) {
    let provider = await providerRepo.findOne({ where: { id: p.id } });
    if (!provider) {
      provider = new ReactoryAiProvider();
      provider.id = p.id;
      applyProviderAccess(provider, p);
      providersAdded++;
    }
    applyProviderFields(provider, p);
    await providerRepo.save(provider);
    totalProviders++;

    let sortOrder = 0;
    for (const m of p.models || []) {
      const model = await modelRepo.findOne({
        where: { providerId: p.id, modelKey: m.id },
      });
      if (model) {
        applyModelFields(model, m, sortOrder++);
        await modelRepo.save(model);
      } else {
        await modelRepo.save(newModel(p.id, m, sortOrder++));
        modelsAdded++;
      }
      totalModels++;
    }
  }

  return { providersCount: totalProviders, modelsCount: totalModels, providersAdded, modelsAdded };
}

export default seedAiProviders;
