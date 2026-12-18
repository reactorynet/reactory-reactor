import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { fromNodeProviderChain, fromTemporaryCredentials } from "@aws-sdk/credential-providers";
import { normalizeAwsConfig, type ProviderAwsConfig } from "../../../ai/providers/provider-auth";

/**
 * Where and as whom an Amazon Bedrock provider calls AWS.
 *
 * Credentials always come from the server's AWS credential chain (environment,
 * shared config or SSO profile, web identity token, container or instance role).
 * Nothing secret is stored in Reactory: `profile` and `roleArn` only choose which
 * of the server's identities signs the requests.
 */
export interface BedrockConnectionSettings {
  region: string;
  profile?: string;
  roleArn?: string;
  roleSessionName?: string;
  /** Endpoint override, e.g. a VPC interface endpoint. Absent: the regional default. */
  endpoint?: string;
}

export const DEFAULT_ROLE_SESSION_NAME = "reactory-bedrock";

/** The provider fields the settings are read from. */
export interface BedrockProviderSource {
  id?: string;
  aws?: ProviderAwsConfig | Record<string, unknown> | null;
  endpointUrl?: string | null;
}

/**
 * Builds the connection settings for a provider. The region falls back to
 * AWS_REGION / AWS_DEFAULT_REGION when the provider sets none; an endpoint
 * override is used only when it is an https URL.
 */
export function resolveBedrockConnectionSettings(
  provider: BedrockProviderSource | undefined,
  env: NodeJS.ProcessEnv = process.env,
): BedrockConnectionSettings {
  const aws = normalizeAwsConfig(provider?.aws);
  const region = aws?.region || env.AWS_REGION?.trim() || env.AWS_DEFAULT_REGION?.trim() || "";
  if (!region) {
    throw new Error(
      `Amazon Bedrock provider '${provider?.id ?? "unknown"}' has no AWS region. ` +
        "Set aws.region for it in providers.yaml (or the provider form), or AWS_REGION on the server.",
    );
  }

  let endpoint: string | undefined;
  const rawEndpoint = typeof provider?.endpointUrl === "string" ? provider.endpointUrl.trim() : "";
  if (rawEndpoint) {
    try {
      if (new URL(rawEndpoint).protocol === "https:") endpoint = rawEndpoint;
    } catch {
      endpoint = undefined;
    }
  }

  return {
    region,
    ...(aws?.profile ? { profile: aws.profile } : {}),
    ...(aws?.roleArn ? { roleArn: aws.roleArn } : {}),
    ...(aws?.roleSessionName ? { roleSessionName: aws.roleSessionName } : {}),
    ...(endpoint ? { endpoint } : {}),
  };
}

/**
 * The credential provider for the settings: the default chain (or the named
 * profile, which may itself assume a role or use SSO), then `roleArn` assumed
 * with those credentials when set. Both layers refresh before expiry.
 */
export function createBedrockCredentialProvider(settings: BedrockConnectionSettings) {
  const base = fromNodeProviderChain(settings.profile ? { profile: settings.profile } : {});
  if (!settings.roleArn) return base;
  return fromTemporaryCredentials({
    masterCredentials: base,
    params: {
      RoleArn: settings.roleArn,
      RoleSessionName: settings.roleSessionName || DEFAULT_ROLE_SESSION_NAME,
    },
    clientConfig: { region: settings.region },
  });
}

const clientCache = new Map<string, BedrockRuntimeClient>();

/**
 * Drops every cached client, so the next request resolves credentials again. Called after
 * an AWS sign-in: a client's credential provider keeps what it last resolved, which may be
 * the expired session the sign-in replaced.
 */
export function clearBedrockRuntimeClients(): void {
  clientCache.clear();
}

function cacheKey(settings: BedrockConnectionSettings): string {
  return JSON.stringify([
    settings.region,
    settings.profile ?? "",
    settings.roleArn ?? "",
    settings.roleSessionName ?? "",
    settings.endpoint ?? "",
  ]);
}

/**
 * One client per distinct settings, kept for the process. Provider services are
 * created per request; sharing the client keeps the resolved (and possibly
 * assumed-role) credentials cached instead of resolving them on every turn.
 */
export function getBedrockRuntimeClient(settings: BedrockConnectionSettings): BedrockRuntimeClient {
  const key = cacheKey(settings);
  let client = clientCache.get(key);
  if (!client) {
    client = new BedrockRuntimeClient({
      region: settings.region,
      credentials: createBedrockCredentialProvider(settings),
      ...(settings.endpoint ? { endpoint: settings.endpoint } : {}),
    });
    clientCache.set(key, client);
  }
  return client;
}

/** Test hook: forget cached clients. */
export function clearBedrockClientCache(): void {
  clientCache.clear();
}

/** True for errors raised while loading AWS credentials (expired SSO, unknown profile, refused role). */
export function isAwsCredentialError(error: any): boolean {
  const name = `${error?.name ?? ""}`;
  return (
    name === "CredentialsProviderError" ||
    name === "TokenProviderError" ||
    /sso session|could not load credentials|profile .* (could not|not) found|unable to (load|resolve) credentials/i.test(
      `${error?.message ?? ""}`,
    )
  );
}

/**
 * True when Bedrock refused a replayed Claude thinking block. A block's signature is bound to
 * the conversation that produced it (system prompt, tools and every earlier message), so it is
 * refused once that prefix has changed ("The block is bound to a different conversation"), and
 * when it cannot be read at all.
 */
export function isThinkingBindingError(error: any): boolean {
  if (`${error?.name ?? ""}` !== "ValidationException" && error?.$metadata?.httpStatusCode !== 400) return false;
  return /`?(signature|data)`? in `?(redacted_)?thinking`? block|bound to a different conversation/i.test(
    `${error?.message ?? ""}`,
  );
}

/**
 * An admin-readable message for a Bedrock or credential error, naming the
 * region and model and, for credential errors, how to fix them.
 */
export function describeBedrockError(
  error: any,
  settings?: Pick<BedrockConnectionSettings, "region" | "profile" | "roleArn">,
  modelId?: string,
): string {
  const where = settings?.region ? ` (${settings.region})` : "";
  const what = modelId ? ` for model ${modelId}` : "";
  const detail = `${error?.name && error.name !== "Error" ? `${error.name}: ` : ""}${error?.message ?? String(error)}`;
  if (isAwsCredentialError(error)) {
    const profileHint = settings?.profile
      ? ` If profile '${settings.profile}' (or its source profile) uses AWS SSO, an administrator can sign in to AWS again from Reactory, or run aws sso login for it on the server.`
      : "";
    return `Could not load AWS credentials for Amazon Bedrock${where}: ${detail}.${profileHint}`;
  }
  if (error?.name === "AccessDeniedException") {
    return `Amazon Bedrock${where} refused the request${what}: ${detail}. Check that the AWS identity may invoke this model in this region.`;
  }
  return `Amazon Bedrock${where} request failed${what}: ${detail}`;
}

/**
 * Connection test for an AWS_SIGV4 provider: load the credentials (which proves
 * the profile, SSO session and role assumption), then, when a model is given,
 * send it a one-line prompt with a small token limit (which proves model access
 * in the region).
 */
export async function testBedrockConnection(
  settings: BedrockConnectionSettings,
  modelId?: string,
): Promise<{ success: boolean; latencyMs: number; message: string; details?: Record<string, unknown> }> {
  const start = Date.now();
  const client = getBedrockRuntimeClient(settings);
  try {
    await client.config.credentials();
  } catch (error) {
    return { success: false, latencyMs: Date.now() - start, message: describeBedrockError(error, settings) };
  }
  if (!modelId) {
    const latencyMs = Date.now() - start;
    return {
      success: true,
      latencyMs,
      message: `AWS credentials loaded for Amazon Bedrock (${settings.region}) in ${latencyMs}ms. Pick a model to test a call.`,
      details: { region: settings.region, source: "aws" },
    };
  }
  try {
    const response = await client.send(
      new ConverseCommand({
        modelId,
        messages: [{ role: "user", content: [{ text: "Reply with the single word OK." }] }],
        inferenceConfig: { maxTokens: 16 },
      }),
    );
    const latencyMs = Date.now() - start;
    return {
      success: true,
      latencyMs,
      message: `Amazon Bedrock (${settings.region}) answered with ${modelId} in ${latencyMs}ms.`,
      details: { region: settings.region, modelId, stopReason: response.stopReason, source: "aws" },
    };
  } catch (error) {
    return {
      success: false,
      latencyMs: Date.now() - start,
      message: describeBedrockError(error, settings, modelId),
    };
  }
}
