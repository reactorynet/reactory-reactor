/**
 * Puts the roles that limit AI providers and models in the server's role catalogue.
 *
 * Other roles are declared in code by the module that checks them. These are typed by an
 * administrator on a provider or a model, so the catalogue can only learn them from the
 * data. Without this, `GOOGLE_GEMINI` would limit a provider, but the role could not be
 * offered when giving roles to a user.
 */
import * as coreRoles from "@reactory/server-modules/reactory-core/roles";
import type { IReactorProviderService } from "../../types/service.types";

interface RoleSourceRegistry {
  registerRoleSource?: (source: {
    id: string;
    nameSpace: string;
    name: string;
    version: string;
    description?: string;
    roles: (context: Reactory.Server.IReactoryContext) => Promise<string[]>;
  }) => void;
}

/** Does nothing on a server whose core module predates role sources. */
export function registerProviderRoleSource(registry: RoleSourceRegistry = coreRoles as RoleSourceRegistry): void {
  registry.registerRoleSource?.({
    id: "reactor.ai-provider-access",
    nameSpace: "reactor",
    name: "AI provider access",
    version: "1.0.0",
    description: "Roles that limit who may use an AI provider or model. Set them on the provider or the model.",
    roles: async (context) => {
      const providers = context.getService<IReactorProviderService>("reactor.ReactorProviderService@1.0.0");
      return (await providers?.getAccessRoles?.()) ?? [];
    },
  });
}
