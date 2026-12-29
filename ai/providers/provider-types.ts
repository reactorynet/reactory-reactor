/**
 * The provider types ReactorConversationService.executeProviderChat can serve. The editor offers
 * the same ones: PROVIDER_TYPE_OPTIONS in forms/aiProviders/edit/schema.ts.
 */
export const ROUTED_PROVIDER_TYPES: readonly string[] = ['openai', 'xai', 'anthropic', 'google', 'bedrock', 'ollama'];

/**
 * The type to show for a provider. One stored with a type that is no longer offered (`custom`
 * was the default) is served by the service of its id, or else by the OpenAI-compatible one.
 */
export function servedProviderType(provider: { id?: string; providerType?: string | null }): string {
  const type = `${provider?.providerType ?? ''}`.toLowerCase();
  if (ROUTED_PROVIDER_TYPES.includes(type)) return type;
  const id = `${provider?.id ?? ''}`.toLowerCase();
  return ROUTED_PROVIDER_TYPES.includes(id) ? id : 'openai';
}
