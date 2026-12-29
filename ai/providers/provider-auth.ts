/**
 * Provider authentication settings: the auth method, the OAuth client config
 * and the credential inputs a user is asked for.
 *
 * Kept free of I/O (no fs, no fetch) so the entity, the seeder, the YAML loader,
 * the service and the GraphQL resolvers can all share it.
 */

/**
 * How users authenticate to a provider.
 *
 * - `API_KEY`      credentials (key, endpoint, ...) saved by a user or an admin.
 * - `OAUTH_DEVICE` each user signs in with the OAuth 2.0 Device Authorization
 *                  Grant (RFC 8628); the server keeps the refresh token.
 * - `NONE`         no credentials (e.g. a local model server).
 * - `AWS_SIGV4`    the server signs each request with AWS Signature V4, using
 *                  the AWS credentials of the server process (environment,
 *                  shared config profile or SSO, web identity, container or
 *                  instance role), optionally a named profile and a role to
 *                  assume. Users enter nothing. Settings: {@link ProviderAwsConfig}.
 */
export type ProviderAuthMethod = 'API_KEY' | 'OAUTH_DEVICE' | 'NONE' | 'AWS_SIGV4';

export const PROVIDER_AUTH_METHODS: readonly ProviderAuthMethod[] = ['API_KEY', 'OAUTH_DEVICE', 'NONE', 'AWS_SIGV4'];

/**
 * Non-secret AWS settings of an `AWS_SIGV4` provider. No keys are stored: the
 * credentials come from the server's AWS credential chain.
 *
 * - `region`          the AWS region to call (e.g. `eu-central-1`).
 * - `profile`         a named profile in the server's shared AWS config. When
 *                     absent the default chain applies (environment first).
 * - `roleArn`         a role to assume with the resolved credentials before
 *                     calling the service.
 * - `roleSessionName` the session name for that role (default `reactory-bedrock`).
 */
export interface ProviderAwsConfig {
  region: string;
  profile?: string;
  roleArn?: string;
  roleSessionName?: string;
}

/**
 * Non-secret settings of a public OAuth client (there is no client secret).
 * Endpoints are discovered from the issuer's metadata document.
 */
export interface ProviderOAuthConfig {
  issuer: string;
  clientId: string;
  scopes: string[];
  audience?: string;
}

/** One credential input the configure dialog renders (GraphQL `ReactorProviderCredentialField`). */
export interface ProviderCredentialField {
  name: string;
  label: string;
  secret: boolean;
  required: boolean;
  placeholder?: string;
  description?: string;
}

/** The provider settings credential fields are derived from. */
export interface ProviderCredentialSource {
  authMethod?: ProviderAuthMethod | string | null;
  endpointUrl?: string | null;
  credentialRequirements?: string[] | null;
  credentialEnvVars?: Record<string, string> | null;
}

/**
 * Normalises a stored or configured auth method. Anything unknown or empty is
 * `API_KEY`, the behaviour every provider had before the field existed.
 */
export function normalizeAuthMethod(value: unknown): ProviderAuthMethod {
  const upper = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return (PROVIDER_AUTH_METHODS as readonly string[]).includes(upper)
    ? (upper as ProviderAuthMethod)
    : 'API_KEY';
}

/** True when `value` names a known auth method (case-insensitive). */
export function isProviderAuthMethod(value: unknown): value is ProviderAuthMethod {
  return typeof value === 'string' && (PROVIDER_AUTH_METHODS as readonly string[]).includes(value.trim().toUpperCase());
}

/**
 * Normalises an OAuth config object (YAML, GraphQL input or the jsonb column).
 * Scopes may be an array or one space/comma separated string. Returns undefined
 * when the value is not an object. Validation is separate
 * ({@link validateProviderOAuthConfig}), so a half-filled config survives here.
 */
export function normalizeOAuthConfig(value: unknown): ProviderOAuthConfig | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const text = (input: unknown): string => (typeof input === 'string' ? input.trim() : '');
  const scopeSource: unknown[] = Array.isArray(raw.scopes)
    ? raw.scopes
    : typeof raw.scopes === 'string'
      ? [raw.scopes]
      : [];
  const scopes = scopeSource
    .filter((scope): scope is string => typeof scope === 'string')
    .flatMap((scope) => scope.split(/[\s,]+/))
    .map((scope) => scope.trim())
    .filter((scope) => scope.length > 0);
  const audience = text(raw.audience);
  return {
    issuer: text(raw.issuer).replace(/\/+$/, ''),
    clientId: text(raw.clientId),
    scopes: Array.from(new Set(scopes)),
    ...(audience ? { audience } : {}),
  };
}

/**
 * Validates an OAuth client config for an `OAUTH_DEVICE` provider and returns
 * the normalised value. Throws an Error with an admin-readable message.
 *
 * The issuer must be an `https://` URL: discovery, the device code and every
 * token travel to it, so plain http is never accepted.
 */
export function validateProviderOAuthConfig(value: unknown): ProviderOAuthConfig {
  const config = normalizeOAuthConfig(value);
  if (!config) {
    throw new Error('OAuth sign-in needs OAuth settings: an issuer, a client id and scopes.');
  }

  let issuerUrl: URL | null = null;
  try {
    issuerUrl = config.issuer ? new URL(config.issuer) : null;
  } catch {
    issuerUrl = null;
  }
  if (!issuerUrl || issuerUrl.protocol !== 'https:' || !issuerUrl.hostname) {
    throw new Error('The OAuth issuer must be an https:// URL, e.g. https://idp.example.com/oauth2/default.');
  }
  if (issuerUrl.username || issuerUrl.password || issuerUrl.search || issuerUrl.hash) {
    throw new Error('The OAuth issuer must be a plain https:// URL without credentials, a query or a fragment.');
  }
  if (!config.clientId) {
    throw new Error('The OAuth client id is required.');
  }
  if (config.scopes.length === 0) {
    throw new Error('At least one OAuth scope is required (e.g. openid email offline_access).');
  }
  return config;
}

/**
 * Normalises an AWS config object (YAML, GraphQL input or the jsonb column):
 * trims every value and drops empty optional ones. Returns undefined when the
 * value is not an object. Validation is separate ({@link validateProviderAwsConfig}).
 */
export function normalizeAwsConfig(value: unknown): ProviderAwsConfig | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const text = (input: unknown): string => (typeof input === 'string' ? input.trim() : '');
  const profile = text(raw.profile);
  const roleArn = text(raw.roleArn);
  const roleSessionName = text(raw.roleSessionName);
  return {
    region: text(raw.region).toLowerCase(),
    ...(profile ? { profile } : {}),
    ...(roleArn ? { roleArn } : {}),
    ...(roleSessionName ? { roleSessionName } : {}),
  };
}

const AWS_REGION_PATTERN = /^[a-z]{2}(-[a-z]+)+-\d+$/;
const AWS_PROFILE_PATTERN = /^[A-Za-z0-9._@+=,-]{1,128}$/;
const AWS_ROLE_ARN_PATTERN = /^arn:aws[a-z-]*:iam::\d{12}:role\/[\w+=,.@/-]{1,512}$/;
const AWS_ROLE_SESSION_NAME_PATTERN = /^[\w+=,.@-]{2,64}$/;

/**
 * Validates the AWS settings of an `AWS_SIGV4` provider and returns the
 * normalised value. Throws an Error with an admin-readable message.
 */
export function validateProviderAwsConfig(value: unknown): ProviderAwsConfig {
  const config = normalizeAwsConfig(value);
  if (!config) {
    throw new Error('AWS sign-in needs AWS settings: at least a region.');
  }
  if (!AWS_REGION_PATTERN.test(config.region)) {
    throw new Error('The AWS region is required and must look like eu-central-1.');
  }
  if (config.profile && !AWS_PROFILE_PATTERN.test(config.profile)) {
    throw new Error('The AWS profile must be a profile name from the shared AWS config, without spaces.');
  }
  if (config.roleArn && !AWS_ROLE_ARN_PATTERN.test(config.roleArn)) {
    throw new Error('The role ARN must look like arn:aws:iam::123456789012:role/path/name.');
  }
  if (config.roleSessionName && !AWS_ROLE_SESSION_NAME_PATTERN.test(config.roleSessionName)) {
    throw new Error('The role session name must be 2 to 64 letters, digits or +=,.@_- characters.');
  }
  return config;
}

/**
 * Validates and normalises the auth settings of a provider create/update.
 *
 * `existing` is the provider's current settings (update) so that changing only
 * the method, or only the OAuth or AWS config, is checked against the stored
 * other half. Returns the values to store; `oauth` and `aws` are undefined when
 * the input leaves them as they are.
 */
export function resolveProviderAuthSettings(
  input: { authMethod?: unknown; oauth?: unknown; aws?: unknown },
  existing?: { authMethod?: unknown; oauth?: ProviderOAuthConfig | null; aws?: ProviderAwsConfig | null }
): { authMethod?: ProviderAuthMethod; oauth?: ProviderOAuthConfig | null; aws?: ProviderAwsConfig | null } {
  const result: { authMethod?: ProviderAuthMethod; oauth?: ProviderOAuthConfig | null; aws?: ProviderAwsConfig | null } = {};

  if (input.authMethod !== undefined && input.authMethod !== null) {
    if (!isProviderAuthMethod(input.authMethod)) {
      throw new Error(`Unknown auth method '${String(input.authMethod)}'. Use one of ${PROVIDER_AUTH_METHODS.join(', ')}.`);
    }
    result.authMethod = normalizeAuthMethod(input.authMethod);
  }

  const effectiveMethod = result.authMethod ?? normalizeAuthMethod(existing?.authMethod);
  const oauthGiven = input.oauth !== undefined && input.oauth !== null;

  if (effectiveMethod === 'OAUTH_DEVICE') {
    result.oauth = validateProviderOAuthConfig(oauthGiven ? input.oauth : existing?.oauth);
  } else if (oauthGiven) {
    // Kept so an admin can switch back to sign-in later; only validated when used.
    result.oauth = normalizeOAuthConfig(input.oauth) ?? null;
  }

  const awsGiven = input.aws !== undefined && input.aws !== null;
  if (effectiveMethod === 'AWS_SIGV4') {
    result.aws = validateProviderAwsConfig(awsGiven ? input.aws : existing?.aws);
  } else if (awsGiven) {
    // Same as OAuth: kept for a later switch back, validated only when used.
    result.aws = normalizeAwsConfig(input.aws) ?? null;
  }

  return result;
}

/**
 * Who may keep their own API key for a provider on their account. Without it a user
 * uses the app-wide key or the server's environment variables, which an administrator
 * sets. Declared on the reactor module so applications may expose it.
 */
export const AI_ALLOW_PROVIDER_USER_KEY_ROLE = "AI_ALLOW_PROVIDER_USER_KEY";

/** Names an environment variable: letters, digits and underscores, not starting with a digit. */
const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** Names a credential field, e.g. apiKey or deploymentName. */
const CREDENTIAL_FIELD_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * Validates the credential to environment variable mapping of a provider and returns
 * it as stored: `{ apiKey: "OPENAI_API_KEY" }`. Accepts that object or the GraphQL
 * list `[{ field, envVar }]`. Blank rows are dropped. Throws an admin-readable Error.
 * Only names are stored; the values stay in the server's environment.
 */
export function normalizeCredentialEnvVars(value: unknown): Record<string, string> {
  if (value === undefined || value === null) return {};
  const entries: Array<[unknown, unknown]> = Array.isArray(value)
    ? value.map((row: any) => [row?.field, row?.envVar])
    : typeof value === "object"
      ? Object.entries(value as Record<string, unknown>)
      : [];
  if (!Array.isArray(value) && typeof value !== "object") {
    throw new Error("Environment variables must be a list of credential fields and variable names.");
  }
  const result: Record<string, string> = {};
  for (const [rawField, rawEnvVar] of entries) {
    const field = typeof rawField === "string" ? rawField.trim() : "";
    const envVar = typeof rawEnvVar === "string" ? rawEnvVar.trim() : "";
    if (!field && !envVar) continue;
    if (!CREDENTIAL_FIELD_NAME_PATTERN.test(field)) {
      throw new Error(`'${field.slice(0, 64)}' is not a credential field name. Use e.g. apiKey, endpoint or deploymentName.`);
    }
    if (!ENV_VAR_NAME_PATTERN.test(envVar)) {
      throw new Error(
        `The environment variable for ${field} must be a variable name such as OPENAI_API_KEY, not a value.`
      );
    }
    if (result[field] !== undefined) {
      throw new Error(`${field} is mapped to more than one environment variable.`);
    }
    result[field] = envVar;
  }
  return result;
}

/** The stored mapping as the GraphQL list `[{ field, envVar }]`. */
export function credentialEnvVarList(value: Record<string, string> | null | undefined): Array<{ field: string; envVar: string }> {
  return Object.entries(value || {})
    .filter(([field, envVar]) => typeof field === "string" && typeof envVar === "string")
    .map(([field, envVar]) => ({ field, envVar }));
}

interface CredentialFieldMeta {
  label: string;
  secret?: boolean;
  description?: string;
}

/** Labels for the credential keys providers declare. Unknown keys get a humanised label. */
const CREDENTIAL_FIELD_META: Record<string, CredentialFieldMeta> = {
  apiKey: { label: 'API key', secret: true },
  endpoint: { label: 'Endpoint URL', description: 'Leave blank to use the provider default.' },
  baseUrl: { label: 'Base URL' },
  organization: { label: 'Organization' },
  project: { label: 'Project' },
  projectId: { label: 'Project ID' },
  deploymentName: { label: 'Deployment name', description: 'Required for Azure OpenAI deployments.' },
  apiVersion: { label: 'API version' },
  region: { label: 'Region' },
  location: { label: 'Location' },
  awsAccessKeyId: { label: 'AWS access key ID', secret: true },
  awsSecretAccessKey: { label: 'AWS secret access key', secret: true },
  awsSessionToken: { label: 'AWS session token', secret: true },
  awsRegion: { label: 'AWS region' },
  accessToken: { label: 'Access token', secret: true },
  token: { label: 'Token', secret: true },
  clientSecret: { label: 'Client secret', secret: true },
  password: { label: 'Password', secret: true },
};

/** Credential key names that hold secrets: keys, secrets, tokens and passwords. */
const SECRET_NAME_PATTERN = /key|secret|token|password|credential/i;

/**
 * True when a credential field holds a secret (render as a password, never
 * echo it back). Unknown names are classified by their name.
 */
export function isSecretCredentialField(name: string): boolean {
  const meta = CREDENTIAL_FIELD_META[name];
  if (meta) return meta.secret === true;
  return SECRET_NAME_PATTERN.test(name);
}

/** "deploymentName" -> "Deployment name". */
function humanizeFieldName(name: string): string {
  const words = name
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .trim()
    .toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : name;
}

/**
 * The credential inputs the configure dialog renders for a provider.
 *
 * - `OAUTH_DEVICE`, `NONE` and `AWS_SIGV4`: none (users sign in, nothing is
 *   needed, or the server's AWS credentials are used).
 * - `API_KEY`: the provider's `credentialRequirements`, then any further
 *   `credentialEnvVars` keys, in declaration order. A field is required when it
 *   is listed in `credentialRequirements`; `apiKey` is always required. When the
 *   provider declares nothing, a single required `apiKey` field.
 *   `endpoint`'s placeholder is the provider's `endpointUrl`.
 */
export function deriveCredentialFields(provider: ProviderCredentialSource): ProviderCredentialField[] {
  const method = normalizeAuthMethod(provider.authMethod);
  if (method !== 'API_KEY') return [];

  const requirements = (provider.credentialRequirements || []).filter(
    (name): name is string => typeof name === 'string' && name.trim().length > 0
  );
  const envKeys = Object.keys(provider.credentialEnvVars || {});
  const names = Array.from(new Set([...requirements, ...envKeys].map((name) => name.trim())));
  if (names.length === 0) names.push('apiKey');

  return names.map((name) => {
    const meta = CREDENTIAL_FIELD_META[name];
    const field: ProviderCredentialField = {
      name,
      label: meta?.label ?? humanizeFieldName(name),
      secret: isSecretCredentialField(name),
      required: name === 'apiKey' || requirements.includes(name),
    };
    if (meta?.description) field.description = meta.description;
    if (name === 'endpoint' && provider.endpointUrl) field.placeholder = provider.endpointUrl;
    return field;
  });
}
