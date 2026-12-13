/**
 * Per-request copies of a persona.
 *
 * `AIPersonaProvider.getPersona` can hand back the object the model registry
 * holds, which every user and request shares. Credentials resolved for one
 * user (an API key, or the OAuth access-token callback of a signed-in user)
 * must never be written onto that object: the next user's request would read
 * them back, from `persona.config` or from the `persona` rung of
 * `resolveProviderCredentials`, and call the provider as the first user.
 *
 * So a request works on its own copy, made by `toRequestPersona`, and
 * credentials are applied with `withResolvedCredentials`, which returns a new
 * persona instead of changing the one it is given.
 */
import type { ApiKeyProvider, IAIPersona } from "../../types/service.types";

/** Config keys that only a request sets; a persona from the registry never legitimately carries them. */
const REQUEST_ONLY_CONFIG_KEYS = ["apiKeyProvider"] as const;

/**
 * Returns a copy of `persona` for one request, with its own `config` object.
 *
 * When `overrides` changes the model or provider, the persona's `config` is
 * dropped: it holds settings for the persona's own model and provider.
 */
export function toRequestPersona(
  persona: IAIPersona,
  overrides?: { modelId?: string; providerId?: string },
): IAIPersona {
  const modelId = overrides?.modelId ?? persona.modelId;
  const providerId = overrides?.providerId ?? persona.providerId;
  const overridden = modelId !== persona.modelId || providerId !== persona.providerId;

  const copy: IAIPersona = { ...persona, modelId, providerId } as IAIPersona;
  if (overridden || !persona.config) {
    delete copy.config;
    return copy;
  }

  const config: Record<string, any> = { ...persona.config };
  for (const key of REQUEST_ONLY_CONFIG_KEYS) delete config[key];
  copy.config = config as IAIPersona["config"];
  return copy;
}

/**
 * Returns `persona` with the resolved credentials in its config, as a new
 * object. A `none` or `persona` result changes nothing, so `persona` itself is
 * returned.
 */
/** What `resolveProviderCredentials` returns; `source` is typed as a plain string by its interface. */
export interface CredentialsForPersona {
  source: string;
  apiKey?: string;
  organization?: string;
  endpoint?: string;
  apiKeyProvider?: ApiKeyProvider;
}

export function withResolvedCredentials(persona: IAIPersona, creds: CredentialsForPersona | undefined | null): IAIPersona {
  if (!creds || creds.source === "none" || creds.source === "persona") return persona;
  return {
    ...persona,
    config: {
      ...persona.config,
      apiKey: creds.apiKey || persona.config?.apiKey,
      apiOrg: creds.organization || persona.config?.apiOrg,
      apiBaseURL: creds.endpoint || persona.config?.apiBaseURL,
      // Present only for a source that issues short-lived keys: lets
      // OpenAIService fetch a current key per request instead of pinning
      // this snapshot.
      apiKeyProvider: creds.apiKeyProvider,
    },
  } as IAIPersona;
}
