import { loadProviders, resolveThinkingSupport, type ModelThinkingSupport } from '../../ai/providers/provider-loader';

/** Compatibility only: resolves the adapter's historical fallback ONCE for a
 * logical turn. Never advertises editable capabilities from family guessing.
 * Provider-pair lookup prevents a gateway using another provider's model record.
 */
export function legacyThinkingSupport(type: string, providerId: string, modelId: string): ModelThinkingSupport | undefined {
  if (type !== 'anthropic' && type !== 'bedrock') return undefined;
  if (type === 'bedrock' && !/(^|\.)anthropic\./.test(modelId)) return { mode: 'none' };
  try {
    const providers = loadProviders();
    const provider = providers.find(p => p.id === providerId)
      ?? providers.find(p => p.id.toLowerCase() === providerId.toLowerCase());
    const model = provider?.models.find(m => m.id === modelId);
    if (model) return resolveThinkingSupport(model);
  } catch { /* Preserve established family fallback when registry YAML is absent. */ }
  if (type === 'bedrock') return { mode: 'none' };
  if (['claude-opus-4-8','claude-opus-4-7','claude-opus-4-6','claude-sonnet-5','claude-sonnet-4-6','claude-fable-5','claude-mythos-5'].some(p => modelId.includes(p))) {
    return { mode: 'adaptive', effort: 'high', display: 'summarized' };
  }
  if (['claude-sonnet-4-5','claude-sonnet-4','claude-3-7-sonnet','claude-3-5-sonnet'].some(p => modelId.includes(p))) return { mode: 'budget' };
  return { mode: 'none' };
}
