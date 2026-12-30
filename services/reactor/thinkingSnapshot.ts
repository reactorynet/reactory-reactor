import { legacyThinkingSupport } from './legacyThinking';
import type { ModelThinkingSupport } from '../../ai/providers/provider-loader';
import type { ReactorProviderConfig } from '../../types/model.types';
import { isBedrockGptModel } from './providers/openaiEndpoints';
import { refusesForcedToolChoice } from './providers/claudeStructuredOutput';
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
function buildThinkingSnapshotInternal(args: {
  turnId: string; providerId: string; modelId: string; type: string;
  metadata?: ModelThinkingSupport; modelMaxTokens?: number; persona?: any;
  preference?: ThinkingPreference; config?: ReactorProviderConfig;
}): ThinkingSnapshot {
  const { config, metadata, type, modelId } = args;
  let explicit = cleanThinkingPreference(config?.thinking ?? {});
  // Validate both explicit surfaces independently, even if one wins precedence.
  if (Object.keys(explicit).length && metadata?.supported !== true) throw new Error('Thinking controls are not configured for this model');
  if (explicit.budgetTokens !== undefined) thinkingPayload(type, modelId, metadata, { budgetTokens: explicit.budgetTokens }, config?.maxTokens ?? args.persona?.maxTokens ?? args.modelMaxTokens);
  if (explicit.automatic) thinkingPayload(type, modelId, metadata, { automatic: true });
  if (explicit.effort !== undefined) thinkingPayload(type, modelId, metadata, { effort: explicit.effort });
  // `reasoningEffort` is a provider-agnostic hint that workflows set without knowing the model. One
  // with no effort levels (a token budget, an on/off switch) ignores it, as it did before it had metadata.
  let effortHint = metadata?.supported === true && metadata.control !== 'levels' ? undefined : config?.reasoningEffort;
  // OpenAI spells Off as effort `none`. GPT profiles offer Off instead of listing it as a level.
  const gpt = type === 'openai-responses' || (type === 'bedrock' && isBedrockGptModel(modelId));
  if (gpt && effortHint === 'none' && metadata?.canDisable && !metadata.levels?.includes('none')) {
    effortHint = undefined;
    if (!Object.keys(explicit).length) explicit = { enabled: false };
  }
  if (effortHint !== undefined && metadata?.supported != null) thinkingPayload(type, modelId, metadata, { effort: effortHint });
  const effective = resolveEffectiveThinking(explicit, effortHint, args.preference, metadata, args.persona);
  const { source, sources, explanation, ...selection } = effective;
  const hasControls = metadata?.supported === true || Object.keys(explicit).length > 0 || Object.keys(args.preference ?? {}).length > 0;
  const maxTokens = config?.maxTokens ?? args.persona?.maxTokens ?? (hasControls ? args.modelMaxTokens : undefined) ?? (type === 'anthropic' || type === 'bedrock' ? 16000 : undefined);
  // Models that refuse a forced tool get neither from the adapters, so their thinking stays as configured.
  const forced = !refusesForcedToolChoice(modelId)
    && (!!config?.structuredOutput || (config?.toolChoice != null && typeof config.toolChoice === 'object'));
  let resolvedThinking: Record<string, any> | undefined;
  const usesNewControls = Object.keys(explicit).length > 0 || Object.keys(args.preference ?? {}).length > 0 || metadata?.supported === true;
  if (usesNewControls && (Object.keys(selection).length || Object.keys(explicit).length)) {
    assertNoThinkingRawConflict(config?.raw);
    if (forced && ['anthropic', 'bedrock'].includes(type) && selection.enabled !== false) {
      // The hint gives way, as inherited settings do: `structuredOutput` with `reasoningEffort` is a
      // documented AgentConversation step configuration.
      if (Object.keys(explicit).length) throw new Error('Explicit thinking conflicts with forced structured output');
      // A model that always thinks refuses `disabled`, and GPT does not know the field, so they get
      // no thinking field at all.
      const sendNothing = metadata?.canDisable === false || gpt;
      resolvedThinking = sendNothing ? {} : { thinking: { type: 'disabled' } };
      if (sendNothing) delete effective.enabled; else effective.enabled = false;
      delete effective.effort; delete effective.budgetTokens; delete effective.automatic;
      effective.explanation = sendNothing
        ? 'Thinking settings are not sent with this forced structured-output request.'
        : 'Inherited thinking is disabled for this forced structured-output request.';
    } else resolvedThinking = thinkingPayload(type, modelId, metadata, selection, maxTokens);
  }
  // Freeze historical fallback as concrete wire fields, not a later adapter lookup.
  // This does not advertise guessed controls: new overrides still require metadata.
  const frozenMetadata = metadata ?? legacyThinkingSupport(type, args.providerId, modelId);
  if (!usesNewControls && frozenMetadata && ['anthropic', 'bedrock'].includes(type)) {
    if (frozenMetadata.mode === 'none' || frozenMetadata.supported === false) {
      // Explicit empty resolved fragment freezes no-thinking without sending an
      // unsupported Anthropic `thinking` field to a non-Anthropic Bedrock model.
      resolvedThinking = {};
    } else if (args.persona?.enableThinking === false || forced) {
      resolvedThinking = { thinking: { type: 'disabled' } };
    } else if (frozenMetadata.mode === 'adaptive') {
      resolvedThinking = { thinking: { type: 'adaptive', ...(frozenMetadata.display ? { display: frozenMetadata.display } : {}) },
        ...(frozenMetadata.effort ? { output_config: { effort: frozenMetadata.effort } } : {}) };
    } else if (frozenMetadata.mode === 'budget') {
      const limit = maxTokens ?? 16000;
      if (limit <= 1024) throw new Error('Legacy thinking budget cannot fit final output limit');
      resolvedThinking = { thinking: { type: 'enabled', budget_tokens: Math.max(1024, Math.min(args.persona?.thinkingBudget ?? 10000, limit - 1024)) } };
    }
  }
  return JSON.parse(JSON.stringify({ version: 1, turnId: args.turnId, providerId: args.providerId, modelId, type,
    effective, metadata: frozenMetadata, resolvedThinking, maxTokens, structuredOutput: config?.structuredOutput, toolChoice: config?.toolChoice,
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

export const SAVED_THINKING_RESET_MESSAGE = 'Saved thinking settings are no longer supported for this model. Reset thinking settings.';
export class SavedThinkingPreferenceError extends Error {
  readonly code = 'SAVED_THINKING_PREFERENCE_INVALID';
  constructor() { super(SAVED_THINKING_RESET_MESSAGE); this.name = 'SavedThinkingPreferenceError'; }
}
/** Distinguish stale stored choices from invalid explicit requests or broken defaults. */
export function buildThinkingSnapshot(args: Parameters<typeof buildThinkingSnapshotInternal>[0]): ThinkingSnapshot {
  try { return buildThinkingSnapshotInternal(args); }
  catch (error) {
    if (Object.keys(args.preference ?? {}).length) {
      // Only classify as a saved-choice conflict if the identical request works
      // without that stored layer. Explicit errors/default bugs must still surface.
      try { buildThinkingSnapshotInternal({ ...args, preference: undefined }); }
      catch { throw error; }
      throw new SavedThinkingPreferenceError();
    }
    throw error;
  }
}
