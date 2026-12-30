/**
 * Which OpenAI-compatible endpoints and models are used through the Responses API.
 *
 * From GPT-5.4, `/chat/completions` refuses a reasoning effort together with function tools, and
 * some GPT-6 models refuse function tools there altogether. OpenAI and Azure serve those models at
 * `/responses`. Every other endpoint and model stays on chat completions. No SDK or database
 * imports: the provider registry uses this too, to offer a thinking control only where the chosen
 * level can be sent.
 */

const OPENAI_DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const AZURE_HOST = /\.(openai\.azure\.com|cognitiveservices\.azure\.com|services\.ai\.azure\.com)$/;

/** GPT-5.4 and later. gpt-oss, GPT-4 and the o-series are not. */
export function isGptReasoningModel(modelId?: string | null): boolean {
  const version = /(?:^|[^a-z])gpt-(\d+)(?:\.(\d+))?(?![\da-z])/i.exec(`${modelId ?? ''}`);
  if (!version) return false;
  const major = Number(version[1]);
  return major > 5 || (major === 5 && Number(version[2] ?? 0) >= 4);
}

/** GPT on Amazon Bedrock, such as `global.openai.gpt-6-luna`. */
export function isBedrockGptModel(modelId?: string | null): boolean {
  return /(^|\.)openai\./.test(`${modelId ?? ''}`) && isGptReasoningModel(modelId);
}

/** Azure's version 1 API, which takes no `api-version` and is the one that has `/responses`. */
export function isAzureV1BaseURL(baseURL?: string | null): boolean {
  return /\/openai\/v1\/*$/i.test(`${baseURL ?? ''}`.trim());
}

/**
 * True when requests for this model go to `/responses`. Decided from the host, because any URL can
 * be configured for the `openai` provider and an unknown server may not have the endpoint.
 */
export function usesResponsesApi(providerId?: string | null, baseURL?: string | null, modelId?: string | null): boolean {
  if (!isGptReasoningModel(modelId)) return false;
  let host: string;
  try {
    host = new URL(`${baseURL ?? ''}`.trim()).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (host === 'api.openai.com' || host.endsWith('.api.openai.com')) return true;
  // An Azure resource can have a custom domain, so the provider id counts as well as the host.
  const azure = AZURE_HOST.test(host) || `${providerId ?? ''}`.toLowerCase() === 'azure-openai';
  return azure && isAzureV1BaseURL(baseURL);
}

/**
 * The base URL a provider has without anyone's credentials. A user's saved credentials can name
 * another one, which only `OpenAIService.initializeClient` knows.
 */
function configuredBaseURL(
  providerId: string,
  endpointUrl: string | null | undefined,
  env: Record<string, string | undefined>,
): string | undefined {
  switch (providerId.toLowerCase()) {
    case 'openai':
      return env.OPENAI_API_BASE_URL || OPENAI_DEFAULT_BASE_URL;
    case 'azure-openai':
      return env.AZURE_OPENAI_ENDPOINT || endpointUrl || undefined;
    default:
      return endpointUrl || undefined;
  }
}

/**
 * The thinking protocol of a model: what `thinkingPayload` builds its request fields for.
 *
 * @param serviceType - The service that serves the provider (`resolveServiceType`).
 */
export function thinkingTypeFor(
  serviceType: string,
  provider: { id: string; endpointUrl?: string | null },
  modelId: string,
  env: Record<string, string | undefined> = process.env,
): string {
  if (['anthropic', 'bedrock', 'google', 'ollama'].includes(serviceType)) return serviceType;
  return usesResponsesApi(provider.id, configuredBaseURL(provider.id, provider.endpointUrl, env), modelId)
    ? 'openai-responses'
    : 'openai';
}
