/**
 * OAuth 2.0 Device Authorization Grant (RFC 8628) sign-in for AI providers.
 *
 * A provider with `authMethod: OAUTH_DEVICE` names a public OAuth client
 * (`issuer`, `clientId`, `scopes`, `audience?`). Each user signs in once:
 *
 *   start  -> POST device_authorization_endpoint, keep the device code here,
 *             hand the user code and verification URL to the client
 *   poll   -> POST token_endpoint (device_code grant) until the user approves
 *   store  -> refresh + access token, encrypted, in
 *             user.authentications["ai-provider:<id>"]
 *   use    -> `createAccessTokenProvider` hands the SDK a current access token,
 *             refreshing it (single-flight) when it is about to expire
 *
 * Secrets: the device code, access tokens and refresh tokens never leave the
 * server, are never logged, and are persisted only through `encryptCredentials`.
 *
 * State is module-level because services are created per `getService` call:
 * pending sign-ins, discovery documents, access tokens and in-flight refreshes
 * must outlive any one service instance. (They are per process; a sign-in
 * started on one server instance must be polled on the same one.)
 */
import type { ApiKeyProvider } from "../../../types/service.types";
import type { ProviderOAuthConfig } from "../../../ai/providers/provider-auth";
import { decryptCredentials, encryptCredentials } from "../../../utils/credential-encryption";

export const AUTH_KEY_PREFIX = "ai-provider:";

/** Request timeout for every call to the identity provider. */
export const OAUTH_REQUEST_TIMEOUT_MS = 10_000;
/** How long a discovery document is reused. */
export const DISCOVERY_TTL_MS = 60 * 60 * 1000;
/** An access token with less than this left is refreshed before use. */
export const ACCESS_TOKEN_MIN_REMAINING_MS = 60_000;
/** RFC 8628 §3.5: add 5 seconds to the polling interval on `slow_down`. */
export const SLOW_DOWN_INCREMENT_SECONDS = 5;
const DEFAULT_POLL_INTERVAL_SECONDS = 5;
const DEFAULT_DEVICE_CODE_LIFETIME_SECONDS = 600;
const DEVICE_CODE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

/** A provider that signs users in with the device flow. */
export interface DeviceAuthProvider {
  id: string;
  name: string;
  oauth: ProviderOAuthConfig;
}

/** Endpoints read from the issuer's metadata document. */
export interface AuthorizationServerMetadata {
  deviceAuthorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
}

/** What `ReactorStartProviderSignIn` returns. Never carries the device code. */
export interface ProviderSignInChallenge {
  providerId: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresAt: Date;
  intervalSeconds: number;
}

export type ProviderSignInState = "PENDING" | "SLOW_DOWN" | "COMPLETE" | "EXPIRED" | "DENIED" | "ERROR";

export interface ProviderSignInPollOutcome {
  state: ProviderSignInState;
  message?: string;
}

/** A user's stored sign-in, decrypted. Server-side only. */
export interface StoredOAuthSignIn {
  refreshToken?: string;
  accessToken?: string;
  /** Epoch milliseconds. */
  accessTokenExpiresAt?: number;
  signedInAs?: string;
  /** Epoch milliseconds, when the IdP says when the refresh token ends. */
  refreshExpiresAt?: number;
  isDefault?: boolean;
}

/** The subset of a user's stored authentication entry used here. */
export interface StoredAuthentication {
  provider: string;
  props?: Record<string, unknown> & { toObject?: () => Record<string, unknown> };
  lastLogin?: Date;
}

/** The subset of the user document used here (mongoose `IUserDocument`). */
export interface AuthenticationOwner {
  _id?: { toString(): string } | string;
  authentications?: StoredAuthentication[];
  setAuthentication(auth: { provider: string; props: Record<string, unknown>; lastLogin?: Date }): Promise<unknown>;
  removeAuthentication(provider: string): Promise<unknown>;
  save(): Promise<unknown>;
  markModified?(path: string): void;
}

/** An error whose message is written for end users. */
export class ProviderSignInError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderSignInError";
  }
}

interface PendingDeviceSignIn {
  deviceCode: string;
  intervalSeconds: number;
  /** Epoch milliseconds. */
  expiresAt: number;
  /** Earliest time (epoch ms) the next poll may reach the IdP. */
  nextPollAt: number;
}

interface CachedAccessToken {
  accessToken: string;
  expiresAt: number;
}

const discoveryCache = new Map<string, { metadata: AuthorizationServerMetadata; expiresAt: number }>();
const pendingSignIns = new Map<string, PendingDeviceSignIn>();
const accessTokenCache = new Map<string, CachedAccessToken>();
const refreshInFlight = new Map<string, Promise<string>>();
/**
 * Bumped whenever a user's sign-in to a provider is cleared (sign-out, a
 * revoked refresh token). A refresh or device poll that started under an older
 * generation must not store or cache what it gets back: dropping its entry from
 * `refreshInFlight` does not stop it.
 */
const signInGenerations = new Map<string, number>();

const generationOf = (key: string): number => signInGenerations.get(key) ?? 0;

/**
 * Runs `fn` after every earlier holder for the same key has finished. Sign-out
 * and the store step of a refresh or device poll take it, so a store can never
 * land between a sign-out's removal and its cache clear (or the reverse).
 */
const signInLocks = new Map<string, Promise<unknown>>();
async function withSignInLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = signInLocks.get(key) ?? Promise.resolve();
  const run = previous.then(fn);
  const tail = run.catch(() => undefined);
  signInLocks.set(key, tail);
  try {
    return await run;
  } finally {
    if (signInLocks.get(key) === tail) signInLocks.delete(key);
  }
}

/** Cache key for one user's sign-in to one provider. */
export function signInKey(userId: string, providerId: string): string {
  return `${userId}:${providerId}`;
}

/** Key of the provider's entry in `user.authentications`. */
export function authKeyFor(providerId: string): string {
  return `${AUTH_KEY_PREFIX}${providerId}`;
}

/** Test hook: forget every pending sign-in, discovery document and token. */
export function resetProviderDeviceAuthState(): void {
  discoveryCache.clear();
  pendingSignIns.clear();
  accessTokenCache.clear();
  refreshInFlight.clear();
  signInGenerations.clear();
}

/** True while a device sign-in is pending for this user and provider. */
export function hasPendingSignIn(userId: string, providerId: string): boolean {
  return pendingSignIns.has(signInKey(userId, providerId));
}

/**
 * Drops the pending sign-in, cached access token and in-flight refresh, and
 * invalidates any refresh or poll still running for this user and provider.
 */
export function clearProviderSignInState(userId: string, providerId: string): void {
  const key = signInKey(userId, providerId);
  signInGenerations.set(key, generationOf(key) + 1);
  pendingSignIns.delete(key);
  accessTokenCache.delete(key);
  refreshInFlight.delete(key);
}

// ── HTTP ──────────────────────────────────────────────────────────────────────

type JsonObject = Record<string, unknown>;

interface JsonResponse {
  ok: boolean;
  status: number;
  body: JsonObject;
}

function asJsonObject(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

function stringField(body: JsonObject, name: string): string | undefined {
  const value = body[name];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberField(body: JsonObject, name: string): number | undefined {
  const value = body[name];
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * fetch with a timeout. Resolves to the parsed JSON body (`{}` when the body
 * is not JSON). Rejects on network errors and timeouts.
 */
async function requestJson(url: string, init: RequestInit): Promise<JsonResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OAUTH_REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const text = await response.text();
    let body: JsonObject = {};
    try {
      body = asJsonObject(text ? JSON.parse(text) : {});
    } catch {
      body = {};
    }
    return { ok: response.ok, status: response.status, body };
  } finally {
    clearTimeout(timer);
  }
}

function postForm(url: string, params: Record<string, string | undefined>): Promise<JsonResponse> {
  const form = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") form.set(name, value);
  }
  return requestJson(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: form.toString(),
  });
}

/** A readable description of an OAuth error body, never just the bare code. */
function describeOAuthError(body: JsonObject, status: number): string {
  const code = stringField(body, "error");
  const description = stringField(body, "error_description");
  if (description && code) return `${description} (${code})`;
  if (description) return description;
  if (code) return `the sign-in service returned "${code}"`;
  return `the sign-in service answered with HTTP ${status}`;
}

// ── Discovery ─────────────────────────────────────────────────────────────────

/**
 * Reads the issuer's metadata: `{issuer}/.well-known/oauth-authorization-server`,
 * falling back to `{issuer}/.well-known/openid-configuration`. Cached per issuer
 * for {@link DISCOVERY_TTL_MS}. Throws a readable error when neither document
 * can be read or the server does not offer device sign-in.
 */
export async function discoverAuthorizationServer(issuer: string): Promise<AuthorizationServerMetadata> {
  const base = issuer.replace(/\/+$/, "");
  const cached = discoveryCache.get(base);
  if (cached && cached.expiresAt > Date.now()) return cached.metadata;

  const documents = [
    `${base}/.well-known/oauth-authorization-server`,
    `${base}/.well-known/openid-configuration`,
  ];

  let tokenOnly: AuthorizationServerMetadata | null = null;
  for (const url of documents) {
    let response: JsonResponse;
    try {
      response = await requestJson(url, { method: "GET", headers: { Accept: "application/json" } });
    } catch {
      continue;
    }
    if (!response.ok) continue;

    const tokenEndpoint = stringField(response.body, "token_endpoint");
    if (!tokenEndpoint) continue;
    const metadata: AuthorizationServerMetadata = {
      deviceAuthorizationEndpoint: stringField(response.body, "device_authorization_endpoint") ?? "",
      tokenEndpoint,
      revocationEndpoint: stringField(response.body, "revocation_endpoint"),
    };
    if (!metadata.deviceAuthorizationEndpoint) {
      tokenOnly = tokenOnly ?? metadata;
      continue;
    }
    discoveryCache.set(base, { metadata, expiresAt: Date.now() + DISCOVERY_TTL_MS });
    return metadata;
  }

  if (tokenOnly) {
    throw new ProviderSignInError(
      `The sign-in service at ${base} does not support device sign-in (it publishes no device_authorization_endpoint). ` +
        "Ask an administrator to enable the device authorization grant for this client."
    );
  }
  throw new ProviderSignInError(
    `Could not read the sign-in service settings from ${base}. Check the provider's OAuth issuer, or try again later.`
  );
}

// ── Tokens and storage ────────────────────────────────────────────────────────

/**
 * Decodes a JWT payload WITHOUT verifying its signature.
 *
 * Used only to show who signed in (`email`, else `sub`). Nothing here trusts
 * the claims for authorization: the token came straight from the token endpoint
 * over TLS, and the provider validates it on every request.
 */
export function decodeJwtPayloadUnverified(token: string | undefined): JsonObject | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    return asJsonObject(JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")));
  } catch {
    return null;
  }
}

function signedInAsFrom(...tokens: Array<string | undefined>): string | undefined {
  for (const token of tokens) {
    const claims = decodeJwtPayloadUnverified(token);
    if (!claims) continue;
    const who = stringField(claims, "email") ?? stringField(claims, "sub");
    if (who) return who;
  }
  return undefined;
}

function propsObject(auth: StoredAuthentication | undefined): Record<string, unknown> | null {
  if (!auth?.props) return null;
  return typeof auth.props.toObject === "function" ? auth.props.toObject() : { ...auth.props };
}

function findAuthentication(user: AuthenticationOwner | null | undefined, providerId: string): StoredAuthentication | undefined {
  const authKey = authKeyFor(providerId);
  return (user?.authentications || []).find((auth) => auth.provider === authKey);
}

function epochMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value) {
    const parsed = Number.isFinite(Number(value)) ? Number(value) : Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  if (value instanceof Date) return value.getTime();
  return undefined;
}

/**
 * Reads and decrypts the user's stored sign-in for a provider. Returns null
 * when there is none or it cannot be decrypted.
 */
export function readStoredSignIn(user: AuthenticationOwner | null | undefined, providerId: string): StoredOAuthSignIn | null {
  const raw = propsObject(findAuthentication(user, providerId));
  if (!raw) return null;
  let props: Record<string, unknown>;
  try {
    props = decryptCredentials(raw);
  } catch {
    return null;
  }
  const text = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);
  return {
    refreshToken: text(props.refreshToken),
    accessToken: text(props.accessToken),
    accessTokenExpiresAt: epochMs(props.accessTokenExpiresAt),
    signedInAs: text(props.signedInAs),
    refreshExpiresAt: epochMs(props.refreshExpiresAt),
    isDefault: props.isDefault === true,
  };
}

/**
 * Writes the sign-in, replacing whatever the entry held before (e.g. an old
 * API key). Tokens and the display name are encrypted; the method, the expiry
 * times and the default flag are not secret.
 */
async function storeSignIn(user: AuthenticationOwner, providerId: string, signIn: StoredOAuthSignIn): Promise<void> {
  const secrets: Record<string, string> = {};
  if (signIn.refreshToken) secrets.refreshToken = signIn.refreshToken;
  if (signIn.accessToken) secrets.accessToken = signIn.accessToken;
  if (signIn.signedInAs) secrets.signedInAs = signIn.signedInAs;

  const props: Record<string, unknown> = {
    authMethod: "OAUTH_DEVICE",
    ...encryptCredentials(secrets),
    ...(signIn.accessTokenExpiresAt ? { accessTokenExpiresAt: signIn.accessTokenExpiresAt } : {}),
    ...(signIn.refreshExpiresAt ? { refreshExpiresAt: signIn.refreshExpiresAt } : {}),
    ...(signIn.isDefault ? { isDefault: true } : {}),
  };

  const existing = findAuthentication(user, providerId);
  if (existing) {
    // setAuthentication merges props, which would keep stale keys; replace instead.
    existing.props = props;
    existing.lastLogin = new Date();
    user.markModified?.("authentications");
    await user.save();
    return;
  }
  await user.setAuthentication({ provider: authKeyFor(providerId), props, lastLogin: new Date() });
}

interface TokenSet {
  accessToken: string;
  accessTokenExpiresAt?: number;
  refreshToken?: string;
  refreshExpiresAt?: number;
  idToken?: string;
}

function readTokenSet(body: JsonObject, now: number): TokenSet | null {
  const accessToken = stringField(body, "access_token");
  if (!accessToken) return null;
  const expiresIn = numberField(body, "expires_in");
  // `refresh_token_expires_in` / `refresh_expires_in` are vendor extensions; use either when present.
  const refreshExpiresIn = numberField(body, "refresh_token_expires_in") ?? numberField(body, "refresh_expires_in");
  return {
    accessToken,
    accessTokenExpiresAt: expiresIn ? now + expiresIn * 1000 : undefined,
    refreshToken: stringField(body, "refresh_token"),
    refreshExpiresAt: refreshExpiresIn ? now + refreshExpiresIn * 1000 : undefined,
    idToken: stringField(body, "id_token"),
  };
}

function cacheAccessToken(key: string, accessToken: string | undefined, expiresAt: number | undefined): void {
  if (!accessToken || !expiresAt) return;
  const current = accessTokenCache.get(key);
  if (!current || current.expiresAt < expiresAt) {
    accessTokenCache.set(key, { accessToken, expiresAt });
  }
}

// ── Start / poll ──────────────────────────────────────────────────────────────

/**
 * Starts a device sign-in. The device code is kept here, keyed by user and
 * provider; a newer start replaces an older one. The returned challenge holds
 * only what the user needs to see.
 */
export async function startDeviceSignIn(args: { userId: string; provider: DeviceAuthProvider }): Promise<ProviderSignInChallenge> {
  const { userId, provider } = args;
  const metadata = await discoverAuthorizationServer(provider.oauth.issuer);

  let response: JsonResponse;
  try {
    response = await postForm(metadata.deviceAuthorizationEndpoint, {
      client_id: provider.oauth.clientId,
      scope: provider.oauth.scopes.join(" "),
      audience: provider.oauth.audience,
    });
  } catch {
    throw new ProviderSignInError(`Could not reach the sign-in service for ${provider.name}. Try again in a moment.`);
  }

  const deviceCode = stringField(response.body, "device_code");
  const userCode = stringField(response.body, "user_code");
  const verificationUri = stringField(response.body, "verification_uri") ?? stringField(response.body, "verification_url");
  if (!response.ok || !deviceCode || !userCode || !verificationUri) {
    throw new ProviderSignInError(
      `Could not start sign-in to ${provider.name}: ${describeOAuthError(response.body, response.status)}.`
    );
  }

  const now = Date.now();
  const intervalSeconds = numberField(response.body, "interval") ?? DEFAULT_POLL_INTERVAL_SECONDS;
  const lifetimeSeconds = numberField(response.body, "expires_in") ?? DEFAULT_DEVICE_CODE_LIFETIME_SECONDS;
  const expiresAt = now + lifetimeSeconds * 1000;

  // Forget expired entries so abandoned sign-ins do not accumulate.
  for (const [key, pending] of pendingSignIns) {
    if (pending.expiresAt <= now) pendingSignIns.delete(key);
  }
  pendingSignIns.set(signInKey(userId, provider.id), {
    deviceCode,
    intervalSeconds,
    expiresAt,
    nextPollAt: now + intervalSeconds * 1000,
  });

  const verificationUriComplete = stringField(response.body, "verification_uri_complete");
  return {
    providerId: provider.id,
    userCode,
    verificationUri,
    ...(verificationUriComplete ? { verificationUriComplete } : {}),
    expiresAt: new Date(expiresAt),
    intervalSeconds,
  };
}

/**
 * Polls the token endpoint once for a pending sign-in.
 *
 * The minimum interval is enforced here: a poll that comes too early returns
 * SLOW_DOWN without calling the IdP. On success the tokens are stored
 * (encrypted) on `user` and the pending entry is cleared.
 */
export async function pollDeviceSignIn(args: {
  userId: string;
  provider: DeviceAuthProvider;
  user: AuthenticationOwner;
}): Promise<ProviderSignInPollOutcome> {
  const { userId, provider, user } = args;
  const key = signInKey(userId, provider.id);
  const pending = pendingSignIns.get(key);
  const now = Date.now();

  if (!pending) {
    return { state: "ERROR", message: `No sign-in to ${provider.name} is in progress. Start the sign-in again.` };
  }
  if (now >= pending.expiresAt) {
    pendingSignIns.delete(key);
    return { state: "EXPIRED", message: `The sign-in code for ${provider.name} expired. Start the sign-in again.` };
  }
  if (now < pending.nextPollAt) {
    return {
      state: "SLOW_DOWN",
      message: `Checking too often. Wait at least ${pending.intervalSeconds} seconds between checks.`,
    };
  }
  pending.nextPollAt = now + pending.intervalSeconds * 1000;

  let metadata: AuthorizationServerMetadata;
  let response: JsonResponse;
  try {
    metadata = await discoverAuthorizationServer(provider.oauth.issuer);
    response = await postForm(metadata.tokenEndpoint, {
      grant_type: DEVICE_CODE_GRANT,
      device_code: pending.deviceCode,
      client_id: provider.oauth.clientId,
    });
  } catch (error) {
    pendingSignIns.delete(key);
    const message =
      error instanceof ProviderSignInError
        ? error.message
        : `Could not reach the sign-in service for ${provider.name}. Start the sign-in again.`;
    return { state: "ERROR", message };
  }

  const tokens = response.ok ? readTokenSet(response.body, Date.now()) : null;
  if (!tokens) {
    const code = stringField(response.body, "error");
    switch (code) {
      case "authorization_pending":
        return { state: "PENDING" };
      case "slow_down":
        pending.intervalSeconds += SLOW_DOWN_INCREMENT_SECONDS;
        pending.nextPollAt = Date.now() + pending.intervalSeconds * 1000;
        return {
          state: "SLOW_DOWN",
          message: `The sign-in service asked to check less often (every ${pending.intervalSeconds} seconds).`,
        };
      case "expired_token":
        pendingSignIns.delete(key);
        return { state: "EXPIRED", message: `The sign-in code for ${provider.name} expired. Start the sign-in again.` };
      case "access_denied":
        pendingSignIns.delete(key);
        return { state: "DENIED", message: `Sign-in to ${provider.name} was declined.` };
      default:
        pendingSignIns.delete(key);
        return {
          state: "ERROR",
          message: `Sign-in to ${provider.name} failed: ${describeOAuthError(response.body, response.status)}.`,
        };
    }
  }

  const refreshToken = tokens.refreshToken;
  return withSignInLock(key, async (): Promise<ProviderSignInPollOutcome> => {
    // A sign-out (or a newer start) while the token request was out replaced or
    // dropped this pending entry: the sign-in it would store was cancelled.
    if (pendingSignIns.get(key) !== pending) {
      return { state: "ERROR", message: `The sign-in to ${provider.name} was cancelled. Start the sign-in again.` };
    }
    pendingSignIns.delete(key);
    if (!refreshToken) {
      return {
        state: "ERROR",
        message:
          `${provider.name} did not issue a refresh token, so the sign-in cannot be kept. ` +
          "Ask an administrator to add the offline_access scope to the provider.",
      };
    }

    // The account-default flag is stored in clear; read it even if the old entry cannot be decrypted.
    const wasDefault = propsObject(findAuthentication(user, provider.id))?.isDefault === true;
    await storeSignIn(user, provider.id, {
      refreshToken,
      accessToken: tokens.accessToken,
      accessTokenExpiresAt: tokens.accessTokenExpiresAt,
      refreshExpiresAt: tokens.refreshExpiresAt,
      signedInAs: signedInAsFrom(tokens.idToken, tokens.accessToken),
      isDefault: wasDefault,
    });
    accessTokenCache.delete(key);
    cacheAccessToken(key, tokens.accessToken, tokens.accessTokenExpiresAt);
    return { state: "COMPLETE" };
  });
}

// ── Access tokens for requests ────────────────────────────────────────────────

async function refreshAccessToken(args: {
  userId: string;
  provider: DeviceAuthProvider;
  loadUser: () => Promise<AuthenticationOwner | null>;
}): Promise<string> {
  const { userId, provider, loadUser } = args;
  const key = signInKey(userId, provider.id);
  const signInAgain = () => new ProviderSignInError(`Sign in to ${provider.name} again.`);
  const generation = generationOf(key);

  const user = await loadUser();
  const stored = readStoredSignIn(user, provider.id);
  if (!user || !stored?.refreshToken) {
    accessTokenCache.delete(key);
    throw signInAgain();
  }

  // Another process may already have refreshed and stored a current token.
  if (stored.accessToken && stored.accessTokenExpiresAt && stored.accessTokenExpiresAt - Date.now() > ACCESS_TOKEN_MIN_REMAINING_MS) {
    cacheAccessToken(key, stored.accessToken, stored.accessTokenExpiresAt);
    return stored.accessToken;
  }

  const metadata = await discoverAuthorizationServer(provider.oauth.issuer);
  let response: JsonResponse;
  try {
    response = await postForm(metadata.tokenEndpoint, {
      grant_type: "refresh_token",
      refresh_token: stored.refreshToken,
      client_id: provider.oauth.clientId,
    });
  } catch {
    throw new ProviderSignInError(`Could not reach the sign-in service for ${provider.name}. Try again in a moment.`);
  }

  const tokens = response.ok ? readTokenSet(response.body, Date.now()) : null;
  if (!tokens) {
    if (stringField(response.body, "error") === "invalid_grant") {
      // The refresh token was revoked or has expired: the sign-in is over.
      await user.removeAuthentication(authKeyFor(provider.id));
      clearProviderSignInState(userId, provider.id);
      throw signInAgain();
    }
    throw new ProviderSignInError(
      `Could not renew the sign-in to ${provider.name}: ${describeOAuthError(response.body, response.status)}.`
    );
  }

  // The sign-in may have changed while the token request was out. Write only
  // over the sign-in this refresh started from, read again from a fresh user
  // document and under the sign-in lock: saving the document loaded above
  // would put back an entry that a sign-out has since removed.
  return withSignInLock(key, async (): Promise<string> => {
    const current = generationOf(key) === generation ? await loadUser() : null;
    const now = readStoredSignIn(current, provider.id);
    if (generationOf(key) !== generation || !current || !now?.refreshToken) {
      accessTokenCache.delete(key);
      throw signInAgain();
    }
    if (now.refreshToken !== stored.refreshToken) {
      // Another server instance refreshed (or the user signed in again) first; keep what it stored.
      if (now.accessToken && now.accessTokenExpiresAt && now.accessTokenExpiresAt - Date.now() > ACCESS_TOKEN_MIN_REMAINING_MS) {
        cacheAccessToken(key, now.accessToken, now.accessTokenExpiresAt);
        return now.accessToken;
      }
      throw new ProviderSignInError(`The sign-in to ${provider.name} changed while it was being renewed. Try again.`);
    }

    await storeSignIn(current, provider.id, {
      // Keep the old refresh token unless the IdP rotated it.
      refreshToken: tokens.refreshToken ?? stored.refreshToken,
      accessToken: tokens.accessToken,
      accessTokenExpiresAt: tokens.accessTokenExpiresAt,
      refreshExpiresAt: tokens.refreshExpiresAt ?? stored.refreshExpiresAt,
      signedInAs: signedInAsFrom(tokens.idToken, tokens.accessToken) ?? stored.signedInAs,
      isDefault: now.isDefault,
    });
    // An access token without a stated lifetime is used for this request only.
    accessTokenCache.delete(key);
    cacheAccessToken(key, tokens.accessToken, tokens.accessTokenExpiresAt);
    return tokens.accessToken;
  });
}

/**
 * Returns the async key source handed to the SDK for an OAUTH_DEVICE provider.
 *
 * Each call returns the cached access token while it has more than
 * {@link ACCESS_TOKEN_MIN_REMAINING_MS} left, otherwise refreshes it. Refreshes
 * are single-flight per user and provider: concurrent requests share one call
 * to the token endpoint. `loadUser` must load the user document by id (the
 * closure outlives the GraphQL request that created it).
 */
export function createAccessTokenProvider(args: {
  userId: string;
  provider: DeviceAuthProvider;
  loadUser: () => Promise<AuthenticationOwner | null>;
  stored?: StoredOAuthSignIn | null;
}): ApiKeyProvider {
  const { userId, provider, loadUser, stored } = args;
  const key = signInKey(userId, provider.id);
  cacheAccessToken(key, stored?.accessToken, stored?.accessTokenExpiresAt);

  return async (): Promise<string> => {
    const cached = accessTokenCache.get(key);
    if (cached && cached.expiresAt - Date.now() > ACCESS_TOKEN_MIN_REMAINING_MS) {
      return cached.accessToken;
    }
    const inFlight = refreshInFlight.get(key);
    if (inFlight) return inFlight;

    const refresh = refreshAccessToken({ userId, provider, loadUser }).finally(() => {
      if (refreshInFlight.get(key) === refresh) refreshInFlight.delete(key);
    });
    refreshInFlight.set(key, refresh);
    return refresh;
  };
}

// ── Sign out ──────────────────────────────────────────────────────────────────

/**
 * Revokes the stored refresh token at the IdP (best effort: a failure does not
 * stop the sign-out), removes the stored sign-in and clears every cache entry
 * for this user and provider.
 */
export async function signOutDeviceSignIn(args: {
  userId: string;
  /** `oauth` may be missing when an admin has since removed the provider's OAuth settings. */
  provider: { id: string; name: string; oauth?: ProviderOAuthConfig | null };
  user: AuthenticationOwner;
}): Promise<boolean> {
  const { userId, provider, user } = args;
  const key = signInKey(userId, provider.id);
  // Invalidate first, before any await: a refresh or poll that finishes while
  // this runs must not store or cache tokens again.
  clearProviderSignInState(userId, provider.id);

  return withSignInLock(key, async () => {
    const stored = readStoredSignIn(user, provider.id);

    if (stored?.refreshToken && provider.oauth?.issuer) {
      try {
        const metadata = await discoverAuthorizationServer(provider.oauth.issuer);
        if (metadata.revocationEndpoint) {
          await postForm(metadata.revocationEndpoint, {
            token: stored.refreshToken,
            token_type_hint: "refresh_token",
            client_id: provider.oauth.clientId,
          });
        }
      } catch {
        // Best effort: the local sign-in is removed regardless.
      }
    }

    if (findAuthentication(user, provider.id)) {
      await user.removeAuthentication(authKeyFor(provider.id));
    }
    clearProviderSignInState(userId, provider.id);
    return true;
  });
}
