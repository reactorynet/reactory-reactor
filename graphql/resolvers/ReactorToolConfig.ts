import { mutation, query, resolver } from '@reactory/server-core/models/graphql/decorators/resolver';
import Reactory from '@reactorynet/reactory-core';
import { InsufficientPermissions } from '@reactory/server-core/exceptions';
import { hasAnyContextRole, requireSignedIn } from '@reactory/server-modules/reactory-reactor/services/reactor/access';
import { getRuntimeEnvironment } from '@reactory/server-modules/reactory-reactor/ai/tool-environment';
import type ToolConfigService from '@reactory/server-modules/reactory-reactor/services/reactor/ToolConfigService';
import type { ToolOverride } from '@reactory/server-modules/reactory-reactor/ai/tools/tool-config';

/**
 * `ReactorTools` — the tool configuration administration surface.
 *
 * Reads are available to any signed-in user (the list carries nothing secret — it
 * is what the persona GraphQL already exposes about a tool). Every change is
 * ADMIN/SUPERADMIN only: an override decides who may use a tool and whether it
 * exists at all, so a developer role is not enough (same rule as providers).
 *
 * Every mutation delegates to `reactor.ToolConfigService@1.0.0`, which validates
 * the target against the registry, writes the database record, reloads the
 * snapshot and repopulates the persona loader's registries.
 */

const TOOL_CONFIG_ADMIN_ROLES = ['ADMIN', 'SUPERADMIN'];
const TOOL_CONFIG_SERVICE_ID = 'reactor.ToolConfigService@1.0.0';

function requireToolConfigAdmin(context: Reactory.Server.IReactoryContext, operation: string): any {
  const user = requireSignedIn(context, operation);
  if (!hasAnyContextRole(context, TOOL_CONFIG_ADMIN_ROLES)) {
    throw new InsufficientPermissions(
      `User [${user._id}] needs the ADMIN role to use ${operation}.`,
      { operation, allowedRoles: TOOL_CONFIG_ADMIN_ROLES },
    );
  }
  return user;
}

function toolConfigService(context: Reactory.Server.IReactoryContext): ToolConfigService {
  const service = context?.getService?.<ToolConfigService>(TOOL_CONFIG_SERVICE_ID);
  if (!service) {
    throw new Error('ToolConfigService is not available.');
  }
  return service;
}

function normalizeKind(kind?: string | null): 'tool' | 'macro' | undefined {
  if (!kind) return undefined;
  const normalised = String(kind).trim().toLowerCase();
  if (normalised === 'tool' || normalised === 'macro') return normalised;
  throw new Error(`Unknown tool configuration kind "${kind}" — expected "tool" or "macro".`);
}

@resolver
class ReactorToolConfigResolver {
  resolver: any;

  @query('ReactorTools')
  async ReactorTools(
    _: any,
    args: { search?: string; environment?: string },
    context: Reactory.Server.IReactoryContext,
  ) {
    requireSignedIn(context, 'ReactorTools');
    const service = toolConfigService(context);
    let views = await service.getConfigurations();

    if (args?.search) {
      const term = args.search.trim().toLowerCase();
      views = views.filter((view) =>
        view.name.toLowerCase().includes(term)
        || (view.description || '').toLowerCase().includes(term)
        || (view.macro || '').toLowerCase().includes(term)
        || (view.category || '').toLowerCase().includes(term),
      );
    }
    if (args?.environment) {
      const environment = String(args.environment).trim().toUpperCase();
      views = views.filter((view) => view.environment === environment);
    }

    return views;
  }

  @query('ReactorToolConfiguration')
  async ReactorToolConfiguration(
    _: any,
    args: { name: string; kind?: string },
    context: Reactory.Server.IReactoryContext,
  ) {
    requireSignedIn(context, 'ReactorToolConfiguration');
    const service = toolConfigService(context);
    return await service.getConfiguration(args.name, normalizeKind(args.kind));
  }

  @query('ReactorToolRuntimeEnvironment')
  async ReactorToolRuntimeEnvironment(_: any, __: any, context: Reactory.Server.IReactoryContext) {
    requireSignedIn(context, 'ReactorToolRuntimeEnvironment');
    return getRuntimeEnvironment();
  }

  @query('ReactorToolConfigInfo')
  async ReactorToolConfigInfo(_: any, __: any, context: Reactory.Server.IReactoryContext) {
    requireSignedIn(context, 'ReactorToolConfigInfo');
    return toolConfigService(context).getStoreInfo();
  }

  @mutation('ReactorUpdateToolConfiguration')
  async ReactorUpdateToolConfiguration(
    _: any,
    args: { name: string; kind?: string; input: ToolOverride },
    context: Reactory.Server.IReactoryContext,
  ) {
    const user = requireToolConfigAdmin(context, 'ReactorUpdateToolConfiguration');
    const service = toolConfigService(context);
    return await service.updateConfiguration({
      name: args.name,
      kind: normalizeKind(args.kind) || 'tool',
      input: args.input || {},
      updatedBy: user?._id?.toString?.() || user?.email,
    });
  }

  @mutation('ReactorResetToolConfiguration')
  async ReactorResetToolConfiguration(
    _: any,
    args: { name: string; kind?: string },
    context: Reactory.Server.IReactoryContext,
  ) {
    requireToolConfigAdmin(context, 'ReactorResetToolConfiguration');
    const service = toolConfigService(context);
    return await service.resetConfiguration(args.name, normalizeKind(args.kind));
  }

  @mutation('ReactorResetAllToolConfigurations')
  async ReactorResetAllToolConfigurations(
    _: any,
    __: any,
    context: Reactory.Server.IReactoryContext,
  ) {
    requireToolConfigAdmin(context, 'ReactorResetAllToolConfigurations');
    const service = toolConfigService(context);
    return await service.resetAllConfigurations();
  }
}

export default ReactorToolConfigResolver;
