import { IReactorProviderService } from "../../../types/service.types";

/**
 * The registry's `endpointUrl` for a provider, if any. Matches the id
 * case-insensitively, since conversations carry a lowercased provider id while
 * registry ids may be mixed case (e.g. "Gateway").
 */
export async function resolveRegistryEndpointUrl(
  providerService: Pick<IReactorProviderService, "getProvider" | "getProviders"> | undefined,
  providerId: string,
): Promise<string | undefined> {
  const provider = await findRegistryProvider(providerService, providerId);
  const endpointUrl = typeof provider?.endpointUrl === "string" ? provider.endpointUrl.trim() : "";
  return endpointUrl || undefined;
}

/**
 * The registry entry for a provider, matched case-insensitively like
 * {@link resolveRegistryEndpointUrl}. Undefined when there is none or the lookup fails.
 */
export async function findRegistryProvider(
  providerService: Pick<IReactorProviderService, "getProvider" | "getProviders"> | undefined,
  providerId: string,
): Promise<any | undefined> {
  if (!providerService?.getProvider) return undefined;
  try {
    let provider: { id?: unknown } | undefined = await providerService.getProvider(providerId);
    if (!provider && providerService.getProviders) {
      const wanted = providerId.toLowerCase();
      const all: Array<{ id?: unknown }> = await providerService.getProviders();
      provider = all.find((p) => typeof p?.id === "string" && p.id.toLowerCase() === wanted);
    }
    return provider ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * The Anthropic SDK appends `/v1/messages` to its base URL, so a base URL that
 * already ends in `/v1` (as `https://api.anthropic.com/v1` in older registry
 * rows does) would request `/v1/v1/messages`. Accept either spelling.
 */
export function normalizeAnthropicBaseURL(url: string): string {
  return url.trim().replace(/\/+$/, "").replace(/\/v1$/, "");
}
