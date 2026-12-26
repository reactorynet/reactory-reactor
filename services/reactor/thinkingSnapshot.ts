import type { ModelThinkingSupport } from '../../ai/providers/provider-loader';
import type { ReactorProviderConfig } from '../../types/model.types';
import { assertNoThinkingRawConflict, cleanThinkingPreference, resolveEffectiveThinking, thinkingPayload, type ThinkingPreference, type EffectiveThinking } from './thinking';

export interface ThinkingSnapshot {
  version: 1;
  turnId: string;
  providerId: string;
  modelId: string;
  type: string;
  effective: EffectiveThinking;
  metadata?: ModelThinkingSupport;
  resolvedThinking?: Record<string, any>;
  maxTokens?: number;
  legacyEffort?: string;
  structuredOutput?: ReactorProviderConfig['structuredOutput'];
  toolChoice?: ReactorProviderConfig['toolChoice'];
  toolCallIds?: string[];
}
export function buildThinkingSnapshot(args: {
  turnId: string; providerId: string; modelId: string; type: string;
  metadata?: ModelThinkingSupport; modelMaxTokens?: number; persona?: any;
  preference?: ThinkingPreference; config?: ReactorProviderConfig;
}): ThinkingSnapshot {
  const { config, metadata, type, modelId } = args;
  const explicit = cleanThinkingPreference(config?.thinking ?? {});
  // Validate both explicit surfaces independently, even if one wins precedence.
  if (Object.keys(explicit).length && metadata?.supported !== true) throw new Error('Thinking controls are not configured for this model');
  if (explicit.budgetTokens !== undefined) thinkingPayload(type, modelId, metadata, { budgetTokens: explicit.budgetTokens }, config?.maxTokens ?? args.persona?.maxTokens ?? args.modelMaxTokens);
  if (explicit.automatic) thinkingPayload(type, modelId, metadata, { automatic: true });
  if (explicit.effort !== undefined) thinkingPayload(type, modelId, metadata, { effort: explicit.effort });
  if (config?.reasoningEffort !== undefined && metadata?.supported !== undefined) thinkingPayload(type, modelId, metadata, { effort: config.reasoningEffort });
  const effective = resolveEffectiveThinking(explicit, config?.reasoningEffort, args.preference, metadata, args.persona);
  const { source, sources, explanation, ...selection } = effective;
  const hasControls = metadata?.supported === true || Object.keys(explicit).length > 0 || Object.keys(args.preference ?? {}).length > 0;
  const maxTokens = config?.maxTokens ?? args.persona?.maxTokens ?? (hasControls ? args.modelMaxTokens : undefined) ?? (type === 'anthropic' || type === 'bedrock' ? 16000 : undefined);
  const forced = !!config?.structuredOutput || (config?.toolChoice != null && typeof config.toolChoice === 'object');
  let resolvedThinking: Record<string, any> | undefined;
  const usesNewControls = Object.keys(explicit).length > 0 || Object.keys(args.preference ?? {}).length > 0 || metadata?.supported === true;
  if (usesNewControls && (Object.keys(selection).length || Object.keys(explicit).length)) {
    assertNoThinkingRawConflict(config?.raw);
    if (forced && ['anthropic', 'bedrock'].includes(type) && selection.enabled !== false) {
      if (Object.keys(explicit).length || config?.reasoningEffort !== undefined) throw new Error('Explicit thinking conflicts with forced structured output');
      resolvedThinking = { thinking: { type: 'disabled' } };
      effective.enabled = false;
      delete effective.effort; delete effective.budgetTokens; delete effective.automatic;
      effective.explanation = 'Inherited thinking is disabled for this forced structured-output request.';
    } else resolvedThinking = thinkingPayload(type, modelId, metadata, selection, maxTokens);
  }
  return JSON.parse(JSON.stringify({ version: 1, turnId: args.turnId, providerId: args.providerId, modelId, type,
    effective, metadata, resolvedThinking, maxTokens, structuredOutput: config?.structuredOutput, toolChoice: config?.toolChoice,
    legacyEffort: !usesNewControls ? config?.reasoningEffort : undefined,
  }));
}
export function applyThinkingSnapshot(config: ReactorProviderConfig | undefined, snapshot: ThinkingSnapshot): ReactorProviderConfig {
  if (snapshot.version !== 1 || !snapshot.turnId || !snapshot.providerId || !snapshot.modelId) throw new Error('Invalid thinking turn snapshot');
  return { ...config, thinkingResolved: true, thinking: undefined, reasoningEffort: snapshot.legacyEffort,
    modelThinking: snapshot.metadata, resolvedThinking: snapshot.resolvedThinking,
    structuredOutput: snapshot.structuredOutput, toolChoice: snapshot.toolChoice,
    ...(snapshot.maxTokens !== undefined ? { maxTokens: snapshot.maxTokens } : {}),
  };
}
export function resumeThinkingSnapshot(value: any, providerId: string, modelId: string, expectedTurnId?: string): ThinkingSnapshot {
  if (value?.version !== 1 || !value.turnId) throw new Error('No durable thinking snapshot for this continuation; start a new turn');
  if (!expectedTurnId || value.turnId !== expectedTurnId) throw new Error('Continuation does not match its originating turn');
  if (value.providerId !== providerId || value.modelId !== modelId) throw new Error('Continuation model changed; restore the original model or start a new turn');
  return JSON.parse(JSON.stringify(value));
}
