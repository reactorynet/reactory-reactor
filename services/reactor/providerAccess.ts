/**
 * Who may use which AI provider and model.
 *
 * Two settings, on a provider and on each of its models:
 *
 *  - `isEnabled: false`: nobody may use it, administrators included. It stays in the
 *    administration screens, where it can be enabled again.
 *  - `roles`: only a user holding at least one of these roles may use it. `USER` is the
 *    stored default and means "no limit"; it is ignored when another role is set, so adding
 *    `GOOGLE_GEMINI` beside it limits the provider rather than leaving it open to everyone.
 *
 * A model's roles come on top of its provider's: a model limited to `GOOGLE_GEMINI_NEON`
 * under a provider limited to `GOOGLE_GEMINI` needs both.
 *
 * Administrators manage limited providers but get no exception when chatting: a provider
 * limited to `GOOGLE_GEMINI` is for users with `GOOGLE_GEMINI`. Only the server's own
 * background identity (`SYSTEM`) passes role limits, because it is not a person; a disabled
 * provider stops it too.
 *
 * Everything here is pure. `ReactorProviderService` applies it to the registry, and
 * `ReactorConversationService.executeProviderChat`, which every chat request goes through,
 * enforces it. Hiding a model from a list is a convenience; the enforcement is the check.
 */
import ApiError from "@reactory/server-core/exceptions";
import type { ProviderConfig, ProviderModelConfig } from "../../ai/providers/provider-loader";
import { hasAnyContextRole } from "./access";
import { isSystemIdentity } from "./identity";

/** The stored default, which limits nothing. */
export const OPEN_ROLE = "USER";

/** The server's background identity: passes role limits, not disabled providers. */
const SYSTEM_ROLE = "SYSTEM";

/** Role names are upper snake case by convention, and compared exactly. */
const ROLE_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

export type ProviderAccessReason =
  | "PROVIDER_UNKNOWN"
  | "PROVIDER_DISABLED"
  | "PROVIDER_ROLE"
  | "MODEL_UNKNOWN"
  | "MODEL_DISABLED"
  | "MODEL_ROLE";

export interface ProviderAccessDenial {
  reason: ProviderAccessReason;
  /** Written for the user; names no role. */
  message: string;
  providerId: string;
  modelId?: string;
  /** The roles of which the user holds none. For logs and administrators. */
  requiredRoles?: string[];
}

/** The caller may not use this provider or model. Never retried: the answer will not change. */
export class ProviderAccessError extends ApiError {
  public code: string;

  constructor(denial: ProviderAccessDenial) {
    super(denial.message, {
      providerAccess: { reason: denial.reason, providerId: denial.providerId, modelId: denial.modelId ?? null },
    });
    this.code = "PROVIDER_ACCESS_DENIED";
  }
}

/** By code, not `instanceof`: ApiError is built on an ES5 shim and may be loaded twice. */
export function isProviderAccessError(error: any): boolean {
  return error?.code === "PROVIDER_ACCESS_DENIED";
}

type AccessSettings = { isEnabled?: boolean; roles?: string[] | null } | null | undefined;

/** The roles that limit access, or [] when there is no limit. */
export function requiredRoles(settings: AccessSettings): string[] {
  const roles = Array.isArray(settings?.roles) ? settings!.roles! : [];
  return Array.from(
    new Set(roles.map((role) => `${role ?? ""}`.trim()).filter((role) => role && role !== OPEN_ROLE)),
  );
}

/**
 * Cleans a role list for storage: trimmed, upper case, spaces and hyphens as underscores, no
 * duplicates, and no `USER` beside a role that limits access.
 *
 * Throws on a name that is still not a role name, so a typo is refused rather than stored as
 * a limit nobody can meet.
 */
export function normalizeAccessRoles(roles: unknown): string[] {
  if (roles === undefined || roles === null) return [];
  if (!Array.isArray(roles)) throw new ApiError("Roles must be a list of role names.");
  const cleaned: string[] = [];
  for (const value of roles) {
    const role = `${value ?? ""}`.trim().toUpperCase().replace(/[\s-]+/g, "_");
    if (!role) continue;
    if (!ROLE_NAME.test(role)) {
      throw new ApiError(
        `'${`${value}`.slice(0, 80)}' is not a role name. Use letters, digits and underscores, e.g. GOOGLE_GEMINI.`,
      );
    }
    if (!cleaned.includes(role)) cleaned.push(role);
  }
  const limiting = cleaned.filter((role) => role !== OPEN_ROLE);
  return limiting.length > 0 ? limiting : cleaned;
}

function holdsOneOf(context: any, roles: string[]): boolean {
  return roles.length === 0 || hasAnyContextRole(context, [...roles, SYSTEM_ROLE]) || isSystemIdentity(context?.user);
}

/** Why the caller may not use `provider`, or null when they may. */
export function denyProvider(
  context: any,
  provider: ProviderConfig | null | undefined,
  requestedId?: string,
): ProviderAccessDenial | null {
  if (!provider) {
    const providerId = `${requestedId ?? ""}`;
    return {
      reason: "PROVIDER_UNKNOWN",
      providerId,
      message: `The AI provider '${providerId}' is not set up on this server. Choose another model.`,
    };
  }
  const name = provider.name || provider.id;
  if (provider.isEnabled === false) {
    return {
      reason: "PROVIDER_DISABLED",
      providerId: provider.id,
      message: `${name} is turned off on this server. Choose another model.`,
    };
  }
  const roles = requiredRoles(provider);
  if (!holdsOneOf(context, roles)) {
    return {
      reason: "PROVIDER_ROLE",
      providerId: provider.id,
      requiredRoles: roles,
      message: `You do not have access to ${name}. Choose another model, or ask an administrator for access.`,
    };
  }
  return null;
}

/** True when some model of the provider is disabled or limited to a role. */
function hasRestrictedModels(provider: ProviderConfig): boolean {
  return (provider.models || []).some((model) => model.isEnabled === false || requiredRoles(model).length > 0);
}

/** Why the caller may not use `model`, given that they may use its provider. */
function denyListedModel(
  context: any,
  provider: ProviderConfig,
  model: ProviderModelConfig,
): ProviderAccessDenial | null {
  const name = model.name || model.id;
  if (model.isEnabled === false) {
    return {
      reason: "MODEL_DISABLED",
      providerId: provider.id,
      modelId: model.id,
      message: `${name} is turned off on this server. Choose another model.`,
    };
  }
  const roles = requiredRoles(model);
  if (!holdsOneOf(context, roles)) {
    return {
      reason: "MODEL_ROLE",
      providerId: provider.id,
      modelId: model.id,
      requiredRoles: roles,
      message: `You do not have access to ${name}. Choose another model, or ask an administrator for access.`,
    };
  }
  return null;
}

/**
 * Why the caller may not use `modelId` on `provider`, or null when they may.
 *
 * A model the registry does not list is refused once any model of that provider is disabled
 * or limited. Providers accept several names for one model (a dated id, a `-latest` alias),
 * so an unlisted name could be a limited model under another name, and there is no way to
 * tell. With no restricted models there is nothing to get around, and it is allowed.
 */
export function denyModel(
  context: any,
  provider: ProviderConfig | null | undefined,
  modelId?: string | null,
  requestedId?: string,
): ProviderAccessDenial | null {
  const providerDenial = denyProvider(context, provider, requestedId);
  if (providerDenial || !provider) return providerDenial;

  const id = `${modelId ?? ""}`.trim();
  const model = id ? (provider.models || []).find((candidate) => candidate.id === id) : undefined;
  if (model) return denyListedModel(context, provider, model);
  if (!hasRestrictedModels(provider)) return null;

  const name = provider.name || provider.id;
  return {
    reason: "MODEL_UNKNOWN",
    providerId: provider.id,
    ...(id ? { modelId: id } : {}),
    message: id
      ? `The model '${id}' is not set up for ${name} on this server. Choose another model.`
      : `No model is selected for ${name}. Choose a model.`,
  };
}

/**
 * The providers and models the caller may use, as copies: the registry's own objects are
 * shared. A provider whose every model is out of reach is left out, and a default model the
 * caller cannot use is replaced by their first usable one.
 */
export function usableProviders(context: any, providers: ProviderConfig[]): ProviderConfig[] {
  const usable: ProviderConfig[] = [];
  for (const provider of providers || []) {
    if (denyProvider(context, provider)) continue;
    const all = provider.models || [];
    const models = all.filter((model) => !denyListedModel(context, provider, model));
    if (all.length > 0 && models.length === 0) continue;
    const defaultHidden =
      !!provider.defaultModel &&
      all.some((model) => model.id === provider.defaultModel) &&
      !models.some((model) => model.id === provider.defaultModel);
    usable.push({
      ...provider,
      models,
      ...(defaultHidden ? { defaultModel: models[0]?.id } : {}),
    });
  }
  return usable;
}

/** Every role that limits a provider or a model, sorted. */
export function accessRolesOf(providers: ProviderConfig[]): string[] {
  const roles = new Set<string>();
  for (const provider of providers || []) {
    requiredRoles(provider).forEach((role) => roles.add(role));
    for (const model of provider.models || []) requiredRoles(model).forEach((role) => roles.add(role));
  }
  return Array.from(roles).sort((a, b) => a.localeCompare(b));
}
