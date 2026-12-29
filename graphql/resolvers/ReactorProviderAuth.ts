import {
  query,
  mutation,
  resolver,
} from "@reactory/server-core/models/graphql/decorators/resolver";
import { IReactorProviderService } from "@reactory/server-modules/reactory-reactor/types/service.types";
import ApiError from "@reactory/server-core/exceptions";

const providerServiceOf = (context: Reactory.Server.IReactoryContext): IReactorProviderService =>
  context.getService<IReactorProviderService>("reactor.ReactorProviderService@1.0.0");

/** Sign-in is always for the calling user; there is nothing to do without one. */
const requireUser = (context: Reactory.Server.IReactoryContext): void => {
  if (!context.user) {
    throw new ApiError("Authentication required", { code: "UNAUTHORIZED" });
  }
};

/**
 * Thin GraphQL resolver layer for provider authentication.
 * All auth logic (encryption, user.authentications writes, partner.auth_config
 * admin updates, single-default enforcement, non-secret echo, OAuth device
 * sign-in) lives in ReactorProviderService. The resolver only marshals args
 * and returns.
 */
// @ts-ignore - resolver() is a marker decorator; same pattern used in ReactorProviders.ts
@resolver
class ReactorProviderAuthResolver {
  resolver: any;

  @query("ReactorUserProviderAuth")
  async ReactorUserProviderAuth(
    _: any,
    _args: any,
    context: Reactory.Server.IReactoryContext
  ) {
    const providerService = context.getService<IReactorProviderService>(
      "reactor.ReactorProviderService@1.0.0"
    );
    return providerService.getUserProviderAuth();
  }

  @query("ReactorCanStoreUserProviderKey")
  async ReactorCanStoreUserProviderKey(_: unknown, _args: unknown, context: Reactory.Server.IReactoryContext) {
    if (!context.user) return false;
    return providerServiceOf(context).canStoreUserProviderKey();
  }

  /** ADMIN only; the service refuses anyone else. */
  @query("ReactorAppProviderAuth")
  async ReactorAppProviderAuth(
    _: unknown,
    args: { providerId: string },
    context: Reactory.Server.IReactoryContext
  ) {
    requireUser(context);
    return providerServiceOf(context).getAppProviderAuth(args.providerId);
  }

  /** ADMIN only; the service refuses anyone else. */
  @mutation("ReactorRemoveAppProviderAuth")
  async ReactorRemoveAppProviderAuth(
    _: unknown,
    args: { providerId: string },
    context: Reactory.Server.IReactoryContext
  ) {
    requireUser(context);
    return providerServiceOf(context).removeAppProviderAuth(args.providerId);
  }

  @mutation("ReactorSaveProviderAuth")
  async ReactorSaveProviderAuth(
    _: any,
    args: {
      input: {
        providerId: string;
        credentials: Record<string, any>;
        setAsAccountDefault?: boolean;
        setAsAppDefault?: boolean;
      };
    },
    context: Reactory.Server.IReactoryContext
  ) {
    const providerService = context.getService<IReactorProviderService>(
      "reactor.ReactorProviderService@1.0.0"
    );
    return providerService.saveProviderAuth(args.input);
  }

  @mutation("ReactorRemoveProviderAuth")
  async ReactorRemoveProviderAuth(
    _: any,
    args: { input: { providerId: string } },
    context: Reactory.Server.IReactoryContext
  ) {
    const providerService = context.getService<IReactorProviderService>(
      "reactor.ReactorProviderService@1.0.0"
    );
    return providerService.removeProviderAuth(args.input.providerId);
  }

  @mutation("ReactorStartProviderSignIn")
  async ReactorStartProviderSignIn(
    _: unknown,
    args: { providerId: string },
    context: Reactory.Server.IReactoryContext
  ) {
    requireUser(context);
    return providerServiceOf(context).startProviderSignIn(args.providerId);
  }

  @mutation("ReactorPollProviderSignIn")
  async ReactorPollProviderSignIn(
    _: unknown,
    args: { providerId: string },
    context: Reactory.Server.IReactoryContext
  ) {
    requireUser(context);
    return providerServiceOf(context).pollProviderSignIn(args.providerId);
  }

  @mutation("ReactorProviderSignOut")
  async ReactorProviderSignOut(
    _: unknown,
    args: { providerId: string },
    context: Reactory.Server.IReactoryContext
  ) {
    requireUser(context);
    return providerServiceOf(context).signOutProvider(args.providerId);
  }
}

export default ReactorProviderAuthResolver;
