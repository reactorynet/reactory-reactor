import { query, mutation, resolver, property } from "@reactory/server-core/models/graphql/decorators/resolver";
import { IReactorProviderService, IAIPersonaProviderService } from "@reactory/server-modules/reactory-reactor/types/service.types";
import ApiError, { InsufficientPermissions } from "@reactory/server-core/exceptions";
import { hasAnyContextRole, requireSignedIn } from "@reactory/server-modules/reactory-reactor/services/reactor/access";
import { hasAdministrativeRole } from "@reactory/server-modules/reactory-reactor/services/reactor/identity";
import { servedProviderType } from "@reactory/server-modules/reactory-reactor/ai/providers/provider-types";
import {
  credentialEnvVarList,
  deriveCredentialFields,
  normalizeAuthMethod,
  type ProviderAuthMethod,
  type ProviderAwsConfig,
  type ProviderCredentialField,
  type ProviderOAuthConfig,
} from "@reactory/server-modules/reactory-reactor/ai/providers/provider-auth";

/** The provider fields the auth-related property resolvers read. */
interface ProviderAuthFieldsSource {
  authMethod?: string | null;
  oauth?: ProviderOAuthConfig | null;
  aws?: ProviderAwsConfig | null;
  endpointUrl?: string | null;
  credentialRequirements?: string[] | null;
  credentialEnvVars?: Record<string, string> | null;
}

/** Who may change providers and models, including who else may use them. */
const PROVIDER_ADMIN_ROLES = ["ADMIN", "SUPERADMIN"];

/**
 * Refuses everyone but ADMIN and SUPERADMIN. These changes decide who may use a provider, so
 * a developer's role is not enough: until this check, any signed-in user could have removed
 * a provider's role limit and then used it.
 */
function requireProviderAdmin(context: Reactory.Server.IReactoryContext, operation: string): void {
  const user = requireSignedIn(context, operation);
  if (!hasAnyContextRole(context, PROVIDER_ADMIN_ROLES)) {
    throw new InsufficientPermissions(
      `User [${user._id}] needs the ADMIN role to use ${operation}.`,
      { operation, allowedRoles: PROVIDER_ADMIN_ROLES },
    );
  }
}

/**
 * The registry for the administration queries: all of it for an administrator, and for
 * anyone else only what they may use, so these queries do not reveal what is limited.
 */
async function providersToManage(
  context: Reactory.Server.IReactoryContext,
  providerService: IReactorProviderService,
): Promise<any[]> {
  return hasAdministrativeRole(context) ? providerService.getProviders() : providerService.getUsableProviders();
}

@resolver
class ReactorProvidersResolver {
  resolver: any;

  @property("ReactorProviderConfig", "authMethod")
  ReactorProviderConfigAuthMethod(provider: ProviderAuthFieldsSource): ProviderAuthMethod {
    return normalizeAuthMethod(provider?.authMethod);
  }

  /** The OAuth client settings, only for a sign-in provider. */
  @property("ReactorProviderConfig", "oauth")
  ReactorProviderConfigOAuth(provider: ProviderAuthFieldsSource): ProviderOAuthConfig | null {
    if (normalizeAuthMethod(provider?.authMethod) !== "OAUTH_DEVICE") return null;
    return provider?.oauth ?? null;
  }

  /**
   * The AWS settings, only for an AWS_SIGV4 provider and only for ADMIN users:
   * the profile and role name the server's AWS identities, which other users
   * have no need to see.
   */
  @property("ReactorProviderConfig", "aws")
  ReactorProviderConfigAws(
    provider: ProviderAuthFieldsSource,
    _args: unknown,
    context: Reactory.Server.IReactoryContext
  ): ProviderAwsConfig | null {
    if (normalizeAuthMethod(provider?.authMethod) !== "AWS_SIGV4") return null;
    if (!context?.hasRole?.("ADMIN")) return null;
    return provider?.aws ?? null;
  }

  /** Credential inputs for the configure dialog; [] for OAUTH_DEVICE, NONE and AWS_SIGV4. */
  @property("ReactorProviderConfig", "credentialFields")
  ReactorProviderConfigCredentialFields(provider: ProviderAuthFieldsSource): ProviderCredentialField[] {
    return deriveCredentialFields(provider ?? {});
  }

  /**
   * Which environment variable holds each credential. Names, not values, but they still
   * say where the server keeps its keys, so only ADMIN users see them.
   */
  @property("ReactorProviderConfig", "credentialEnvVars")
  ReactorProviderConfigCredentialEnvVars(
    provider: ProviderAuthFieldsSource,
    _args: unknown,
    context: Reactory.Server.IReactoryContext
  ): Array<{ field: string; envVar: string }> {
    if (!hasAnyContextRole(context, PROVIDER_ADMIN_ROLES)) return [];
    return credentialEnvVarList(provider?.credentialEnvVars);
  }

  @query("ReactorProviders")
  async ReactorProviders(_: any, args: any, context: Reactory.Server.IReactoryContext) {
    const providerService = context.getService<IReactorProviderService>("reactor.ReactorProviderService@1.0.0");
    // What a user picks from: enabled, and within their roles. Administrators get no more
    // here than they may chat with; the administration queries below show everything.
    return await providerService.getUsableProviders();
  }

  @query("ReactorModelsForPersona")
  async ReactorModelsForPersona(
    _: any,
    args: { personaId?: string },
    context: Reactory.Server.IReactoryContext
  ) {
    const providerService = context.getService<IReactorProviderService>("reactor.ReactorProviderService@1.0.0");

    let capabilities: string[] | undefined;
    if (args.personaId) {
      const personaProvider = context.getService<IAIPersonaProviderService>("reactor.AIPersonaProvider@1.0.0");
      const persona = await personaProvider.getPersona(args.personaId);
      if (persona?.capabilities) {
        capabilities = persona.capabilities;
      }
    }

    return await providerService.getModelsForPersona(capabilities);
  }

  @query("ReactorAiProvidersAdmin")
  async ReactorAiProvidersAdmin(
    _: any,
    args: {
      filter?: { isEnabled?: boolean; searchString?: string; providerType?: string };
      paging?: { page?: number; pageSize?: number };
    },
    context: Reactory.Server.IReactoryContext
  ) {
    if (!context.user) {
      throw new ApiError("Authentication required", { code: "UNAUTHORIZED" });
    }

    const providerService = context.getService<IReactorProviderService>("reactor.ReactorProviderService@1.0.0");
    let providers = await providersToManage(context, providerService);

    if (args.filter) {
      const { isEnabled, searchString, providerType } = args.filter;
      if (isEnabled !== undefined) {
        providers = providers.filter((p: any) => p.isEnabled !== !isEnabled);
      }
      if (providerType) {
        providers = providers.filter((p: any) => p.providerType === providerType || p.id === providerType || servedProviderType(p) === providerType);
      }
      if (searchString) {
        const lower = searchString.toLowerCase();
        providers = providers.filter(
          (p: any) =>
            p.name.toLowerCase().includes(lower) ||
            p.id.toLowerCase().includes(lower) ||
            p.description?.toLowerCase().includes(lower)
        );
      }
    }

    const total = providers.length;
    const page = Math.max(1, args.paging?.page || 1);
    const pageSize = Math.max(1, args.paging?.pageSize || 20);
    const start = (page - 1) * pageSize;
    const end = start + pageSize;
    const pagedProviders = providers.slice(start, end);

    return {
      paging: {
        page,
        pageSize,
        total,
        hasNext: end < total,
      },
      providers: pagedProviders,
    };
  }

  @query("ReactorAiModelsAdmin")
  async ReactorAiModelsAdmin(
    _: any,
    args: {
      providerId?: string;
      searchString?: string;
      paging?: { page?: number; pageSize?: number };
    },
    context: Reactory.Server.IReactoryContext
  ) {
    if (!context.user) {
      throw new ApiError("Authentication required", { code: "UNAUTHORIZED" });
    }

    const providerService = context.getService<IReactorProviderService>("reactor.ReactorProviderService@1.0.0");
    let providers = await providersToManage(context, providerService);

    if (args.providerId) {
      providers = providers.filter((p: any) => p.id === args.providerId);
    }

    let allModels: any[] = [];
    for (const p of providers) {
      if (Array.isArray(p.models)) {
        allModels.push(...p.models);
      }
    }

    if (args.searchString) {
      const lower = args.searchString.toLowerCase();
      allModels = allModels.filter(
        (m: any) =>
          m.name.toLowerCase().includes(lower) ||
          m.id.toLowerCase().includes(lower) ||
          m.providerId?.toLowerCase().includes(lower)
      );
    }

    const total = allModels.length;
    const page = Math.max(1, args.paging?.page || 1);
    const pageSize = Math.max(1, args.paging?.pageSize || 20);
    const start = (page - 1) * pageSize;
    const end = start + pageSize;
    const pagedModels = allModels.slice(start, end);

    return {
      paging: {
        page,
        pageSize,
        total,
        hasNext: end < total,
      },
      models: pagedModels,
    };
  }

  @query("ReactorAiProviderAdmin")
  async ReactorAiProviderAdmin(
    _: any,
    args: { id: string },
    context: Reactory.Server.IReactoryContext
  ) {
    if (!context.user) {
      throw new ApiError("Authentication required", { code: "UNAUTHORIZED" });
    }

    const providerService = context.getService<IReactorProviderService>("reactor.ReactorProviderService@1.0.0");
    if (hasAdministrativeRole(context)) return await providerService.getProvider(args.id);
    return (await providerService.getUsableProviders()).find((provider) => provider.id === args.id) ?? null;
  }

  @mutation("ReactorCreateAiProvider")
  async ReactorCreateAiProvider(
    _: any,
    args: { input: any },
    context: Reactory.Server.IReactoryContext
  ) {
    requireProviderAdmin(context, "ReactorCreateAiProvider");

    const providerService = context.getService<IReactorProviderService>("reactor.ReactorProviderService@1.0.0");
    return await providerService.createProvider(args.input);
  }

  @mutation("ReactorUpdateAiProvider")
  async ReactorUpdateAiProvider(
    _: any,
    args: { id: string; input: any },
    context: Reactory.Server.IReactoryContext
  ) {
    requireProviderAdmin(context, "ReactorUpdateAiProvider");

    const providerService = context.getService<IReactorProviderService>("reactor.ReactorProviderService@1.0.0");
    return await providerService.updateProvider(args.id, args.input);
  }

  @mutation("ReactorDeleteAiProvider")
  async ReactorDeleteAiProvider(
    _: any,
    args: { id: string },
    context: Reactory.Server.IReactoryContext
  ) {
    requireProviderAdmin(context, "ReactorDeleteAiProvider");

    const providerService = context.getService<IReactorProviderService>("reactor.ReactorProviderService@1.0.0");
    return await providerService.deleteProvider(args.id);
  }

  @mutation("ReactorCreateAiModel")
  async ReactorCreateAiModel(
    _: any,
    args: { input: any },
    context: Reactory.Server.IReactoryContext
  ) {
    requireProviderAdmin(context, "ReactorCreateAiModel");

    const providerService = context.getService<IReactorProviderService>("reactor.ReactorProviderService@1.0.0");
    return await providerService.createModel(args.input);
  }

  @mutation("ReactorUpdateAiModel")
  async ReactorUpdateAiModel(
    _: any,
    args: { id: string; input: any; providerId?: string },
    context: Reactory.Server.IReactoryContext
  ) {
    requireProviderAdmin(context, "ReactorUpdateAiModel");

    const providerService = context.getService<IReactorProviderService>("reactor.ReactorProviderService@1.0.0");
    return await providerService.updateModel(args.id, { ...args.input, providerId: args.providerId });
  }

  @mutation("ReactorDeleteAiModel")
  async ReactorDeleteAiModel(
    _: any,
    args: { id: string; providerId?: string },
    context: Reactory.Server.IReactoryContext
  ) {
    requireProviderAdmin(context, "ReactorDeleteAiModel");

    const providerService = context.getService<IReactorProviderService>("reactor.ReactorProviderService@1.0.0");
    return await providerService.deleteModel(args.id, args.providerId);
  }

  @mutation("ReactorTestAiProvider")
  async ReactorTestAiProvider(
    _: any,
    args: { id: string; testModelId?: string },
    context: Reactory.Server.IReactoryContext
  ) {
    if (!context.user) {
      throw new ApiError("Authentication required", { code: "UNAUTHORIZED" });
    }

    const providerService = context.getService<IReactorProviderService>("reactor.ReactorProviderService@1.0.0");
    // An administrator may test any provider, including a disabled one; anyone else only a
    // provider they may use. The test runs with the server's credentials.
    if (!hasAnyContextRole(context, PROVIDER_ADMIN_ROLES)) {
      if (args.testModelId) await providerService.assertModelAccess(args.id, args.testModelId);
      else await providerService.assertProviderAccess(args.id);
    }
    return await providerService.testProviderConnection(args.id, args.testModelId);
  }

  @mutation("ReactorSyncAiProvidersFromYaml")
  async ReactorSyncAiProvidersFromYaml(
    _: any,
    args: { overwrite?: boolean },
    context: Reactory.Server.IReactoryContext
  ) {
    requireProviderAdmin(context, "ReactorSyncAiProvidersFromYaml");

    const providerService = context.getService<IReactorProviderService>("reactor.ReactorProviderService@1.0.0");
    return await providerService.syncFromYaml(args.overwrite);
  }
}

export default ReactorProvidersResolver;
