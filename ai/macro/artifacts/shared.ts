import Reactory from '@reactorynet/reactory-core';
import {
  ChatState,
  Macro,
  MacroComponentDefinition,
  MacroToolDefinition,
} from '@reactory/server-modules/reactory-reactor/ai/openai/types/chat';
import { ARTIFACT_SERVICE_ID } from '@reactory/server-modules/reactory-core/types/Artifact';
import type { ReactoryArtifactService } from '@reactory/server-modules/reactory-core/services/ReactoryArtifactService';

export const READ_ROLES = ['USER', 'DEVELOPER', 'ADMIN'];
export const FORM_ROLES = ['ADMIN', 'DEVELOPER'];
export const PUBLISH_ROLES = ['ADMIN', 'DEVELOPER', 'CONTENT-EDITOR'];

export interface ArtifactToolResult {
  success: boolean;
  message?: string;
  error?: string;
  [key: string]: unknown;
}

/** Some providers send an object as JSON text. */
export const asObject = <T,>(value: unknown): T => {
  if (typeof value !== 'string') return value as T;
  try {
    return JSON.parse(value) as T;
  } catch {
    return value as T;
  }
};

/**
 * JSON that an agent reads, changes and sends back.
 *
 * Tool results are cut off below a certain depth and have values removed whose
 * names look like credentials. Text under the key `content` is left as it is, so
 * a definition travels as text under that key. As an object it would come back
 * with parts missing, and saving it would damage the page.
 */
export const verbatim = (value: unknown): { content: string } => ({ content: JSON.stringify(value) });

export interface ArtifactToolContext {
  service: ReactoryArtifactService;
  context: Reactory.Server.IReactoryContext;
  state: ChatState;
}

interface ArtifactToolOptions<TParams> {
  name: string;
  description: string;
  icon: string;
  roles: string[];
  /** Reads only, so an agent may call it without asking. */
  readOnly?: boolean;
  parameters: Record<string, unknown>;
  run: (params: TParams, tools: ArtifactToolContext) => Promise<ArtifactToolResult> | ArtifactToolResult;
}

/**
 * Builds the registration of one tool. A failure becomes a result with a
 * message, because that is what lets the agent correct its call.
 */
export const defineArtifactTool = <TParams,>({
  name,
  description,
  icon,
  roles,
  readOnly = false,
  parameters,
  run,
}: ArtifactToolOptions<TParams>): MacroComponentDefinition<Macro<ArtifactToolResult, TParams>> => {
  const component: Macro<ArtifactToolResult, TParams> = async (params, state, runContext) => {
    const context = (runContext || state.context) as Reactory.Server.IReactoryContext;
    try {
      const service = context.getService<ReactoryArtifactService>(ARTIFACT_SERVICE_ID);
      return await run((params || {}) as TParams, { service, context, state });
    } catch (error) {
      context.error(`${name} failed`, { error }, 'ArtifactTools');
      return { success: false, error: (error as Error)?.message || 'The tool failed.' };
    }
  };

  const tool: MacroToolDefinition = {
    type: 'function',
    roles,
    ...(readOnly ? { safeForAutoExecution: true } : {}),
    function: { name, icon, description, parameters: parameters as MacroToolDefinition['function']['parameters'] },
  };

  return {
    nameSpace: 'reactor-macros',
    name,
    alias: name,
    version: '1.0.0',
    description,
    component,
    roles,
    icon,
    runat: 'server',
    tags: ['artifact', 'page', 'content', 'form'],
    tools: [tool],
  } as MacroComponentDefinition<Macro<ArtifactToolResult, TParams>>;
};
