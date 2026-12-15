/**
 * AWS IAM Identity Center (SSO) sign-in for Amazon Bedrock providers, from inside Reactory.
 *
 * An AWS_SIGV4 provider whose `aws.profile` uses SSO, directly or through `source_profile`,
 * gets its credentials from the token the AWS CLI caches in `~/.aws/sso/cache`. When that
 * token can no longer be refreshed, every request fails until someone runs `aws sso login`
 * on the machine running the server. This module does the same sign-in with the OAuth
 * device flow, so the chat can show the link and code instead:
 *
 *   start -> RegisterClient (kept in memory while it is valid), StartDeviceAuthorization
 *   poll  -> CreateToken (device-code grant) until the user approves
 *   store -> the token cache file the AWS CLI and SDK read, so both see the new sign-in
 *
 * The token is the server's AWS identity, not the identity of the Reactory user who signed
 * in: every user of the provider uses it. The caller therefore lets only administrators
 * start a sign-in.
 *
 * This is for servers that run on a person's own machine. A cloud deployment gives the
 * server its own AWS identity (no `profile`), so there is no SSO session to sign in to.
 *
 * The device code and tokens never leave the server and are never logged.
 *
 * What crosses between the file system and the network is kept narrow on purpose. The only
 * values read from files that are sent anywhere are the config's start URL, region and
 * scopes, each validated, and they go only to `oidc.<region>.amazonaws.com`. No secret is
 * read from a file and sent: the CLI's cached client registration is not reused. The only
 * network data written to a file is the token AWS issues, checked for the shape of a token,
 * to a path derived from the config, never from the response.
 */
import { createHash, randomBytes } from "crypto";
import { promises as fsp, readFileSync } from "fs";
import os from "os";
import path from "path";
import type {
  ProviderSignInChallenge,
  ProviderSignInPollOutcome,
} from "../oauth/ProviderDeviceAuth";

/** Request timeout for every call to the AWS SSO OIDC service. */
export const AWS_SSO_REQUEST_TIMEOUT_MS = 10_000;
/** RFC 8628 §3.5: add 5 seconds to the polling interval on `slow_down`. */
const SLOW_DOWN_INCREMENT_SECONDS = 5;
const DEFAULT_POLL_INTERVAL_SECONDS = 5;
const DEFAULT_DEVICE_CODE_LIFETIME_SECONDS = 600;
const DEVICE_CODE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
/** What the AWS CLI registers with when an `sso-session` names no scopes. */
const DEFAULT_REGISTRATION_SCOPES = ["sso:account:access"];
/** A client registration with less than this left is replaced. */
const REGISTRATION_MIN_REMAINING_MS = 24 * 60 * 60 * 1000;
/** An access token with less than this left counts as expired. */
const ACCESS_TOKEN_MIN_REMAINING_MS = 60_000;
const MAX_SOURCE_PROFILE_HOPS = 10;
const REGION_PATTERN = /^[a-z]{2}(-[a-z]+)+-\d+$/;
/** An OAuth scope as Identity Center names them, e.g. `sso:account:access`. */
const SCOPE_PATTERN = /^[A-Za-z0-9:._\/-]{1,256}$/;
/** Access and refresh tokens: opaque, printable, no whitespace or quotes. */
const TOKEN_PATTERN = /^[A-Za-z0-9._~+\/=:-]{1,16384}$/;
const MAX_TOKEN_LIFETIME_SECONDS = 7 * 24 * 60 * 60;

/** An https start URL without credentials in it, or null. */
function validStartUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? value : null;
  } catch {
    return null;
  }
}

function validRegion(value: string | undefined): string | null {
  return value && REGION_PATTERN.test(value) ? value : null;
}

/** The SSO sign-in behind an AWS profile. */
export interface AwsSsoSession {
  /** The profile the provider names. */
  profile: string;
  /** The `sso-session` name; absent for a profile with `sso_start_url` itself (legacy). */
  sessionName?: string;
  startUrl: string;
  /** The Identity Center region, which serves the OIDC endpoints. */
  region: string;
  /** Registration scopes; empty for a legacy profile, which gets no refresh token. */
  scopes: string[];
}

/** What the token cache says about a session. Never carries a token. */
export interface AwsSsoTokenStatus {
  signedIn: boolean;
  /** When the access token expires. */
  accessTokenExpiresAt?: Date;
  /** The SDK can renew the access token by itself until the Identity Center session ends. */
  refreshable: boolean;
}

/** Tells a chat error which provider to sign in to. */
export interface AwsSsoSignInHint {
  providerId: string;
  method: "AWS_SSO";
}

type IniSections = Record<string, Record<string, string>>;

interface ClientRegistration {
  clientId: string;
  clientSecret: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

interface PendingAwsSsoSignIn {
  session: AwsSsoSession;
  registration: ClientRegistration;
  deviceCode: string;
  intervalSeconds: number;
  /** Epoch milliseconds. */
  expiresAt: number;
  /** Earliest time (epoch ms) the next poll may reach AWS. */
  nextPollAt: number;
}

interface CachedSsoToken {
  startUrl?: string;
  region?: string;
  accessToken?: string;
  expiresAt?: string;
  clientId?: string;
  clientSecret?: string;
  registrationExpiresAt?: string;
  refreshToken?: string;
}

interface JsonResponse {
  ok: boolean;
  status: number;
  errorType?: string;
  body: Record<string, unknown>;
}

// Module-level because provider services are created per request; a sign-in started on one
// request is polled on the next. Per process, like the OAuth device sign-in.
const pendingSignIns = new Map<string, PendingAwsSsoSignIn>();
const registrations = new Map<string, ClientRegistration>();

/** For tests. */
export function resetAwsSsoState(): void {
  pendingSignIns.clear();
  registrations.clear();
}

export function hasPendingAwsSsoSignIn(key: string): boolean {
  return pendingSignIns.has(key);
}

// ── Configuration ────────────────────────────────────────────────────────────

function homeDir(): string {
  return process.env.HOME || os.homedir();
}

export function awsConfigFilePath(): string {
  return process.env.AWS_CONFIG_FILE || path.join(homeDir(), ".aws", "config");
}

/**
 * Parses an AWS shared config file into its sections (`default`, `profile x`,
 * `sso-session y`). Indented continuation lines (nested settings such as `s3 =`) and
 * comments are skipped.
 */
export function parseAwsConfig(text: string): IniSections {
  const sections: IniSections = {};
  let current: Record<string, string> | null = null;
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s/.test(raw) && current && raw.trim()) continue;
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const header = line.match(/^\[\s*([^\]]+?)\s*\]$/);
    if (header) {
      const name = header[1].replace(/\s+/g, " ");
      current = sections[name] = sections[name] || {};
      continue;
    }
    const pair = line.match(/^([^=]+?)\s*=\s*(.*)$/);
    if (pair && current) current[pair[1].trim().toLowerCase()] = pair[2].trim();
  }
  return sections;
}

function readAwsConfig(): IniSections {
  try {
    return parseAwsConfig(readFileSync(awsConfigFilePath(), "utf8"));
  } catch {
    return {};
  }
}

function profileSection(config: IniSections, name: string): Record<string, string> | undefined {
  return name === "default" ? config["default"] ?? config["profile default"] : config[`profile ${name}`];
}

/**
 * The SSO session behind `profile`, following `source_profile` the way the SDK does, or
 * null when the profile does not get its credentials from SSO (static keys, a credential
 * process, an instance role).
 */
export function resolveAwsSsoSession(profile: string | undefined, config: IniSections = readAwsConfig()): AwsSsoSession | null {
  if (!profile) return null;
  const visited = new Set<string>();
  let name = profile;
  for (let hop = 0; hop < MAX_SOURCE_PROFILE_HOPS && !visited.has(name); hop++) {
    visited.add(name);
    const section = profileSection(config, name);
    if (!section) return null;

    // Each value that is later sent to AWS is validated here; a profile with a value that does
    // not pass is treated as one there is nothing to sign in to.
    if (section.sso_session) {
      const session = config[`sso-session ${section.sso_session}`];
      const startUrl = validStartUrl(session?.sso_start_url);
      const region = validRegion(session?.sso_region);
      if (!startUrl || !region) return null;
      const scopes = (session.sso_registration_scopes || "")
        .split(",")
        .map((scope) => scope.trim())
        .filter(Boolean);
      if (!scopes.every((scope) => SCOPE_PATTERN.test(scope))) return null;
      return {
        profile,
        sessionName: section.sso_session,
        startUrl,
        region,
        scopes: scopes.length > 0 ? scopes : DEFAULT_REGISTRATION_SCOPES,
      };
    }
    if (section.sso_start_url) {
      const startUrl = validStartUrl(section.sso_start_url);
      const region = validRegion(section.sso_region);
      if (!startUrl || !region) return null;
      return { profile, startUrl, region, scopes: [] };
    }
    if (!section.source_profile) return null;
    name = section.source_profile;
  }
  return null;
}

/** The token cache file for a session: SHA-1 of the session name, or of the start URL (legacy). */
export function ssoTokenCachePath(session: Pick<AwsSsoSession, "sessionName" | "startUrl">): string {
  const id = session.sessionName ?? session.startUrl;
  const name = createHash("sha1").update(id).digest("hex");
  return path.join(homeDir(), ".aws", "sso", "cache", `${name}.json`);
}

function readCachedToken(session: AwsSsoSession): CachedSsoToken | null {
  try {
    const parsed = JSON.parse(readFileSync(ssoTokenCachePath(session), "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as CachedSsoToken) : null;
  } catch {
    return null;
  }
}

function parseTime(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Whether the server holds a usable SSO sign-in for `session`: an access token that has not
 * expired, or one the SDK can renew with its refresh token. Renewal can still fail once the
 * Identity Center session itself ends; the request that fails then offers a new sign-in.
 */
export function readAwsSsoTokenStatus(session: AwsSsoSession, now = Date.now()): AwsSsoTokenStatus {
  const token = readCachedToken(session);
  if (!token?.accessToken) return { signedIn: false, refreshable: false };
  const expiresAt = parseTime(token.expiresAt);
  const registrationExpiresAt = parseTime(token.registrationExpiresAt);
  const refreshable =
    !!token.refreshToken && !!token.clientId && !!token.clientSecret &&
    (registrationExpiresAt === undefined || registrationExpiresAt > now);
  const current = expiresAt !== undefined && expiresAt - now > ACCESS_TOKEN_MIN_REMAINING_MS;
  return {
    signedIn: current || refreshable,
    ...(expiresAt !== undefined ? { accessTokenExpiresAt: new Date(expiresAt) } : {}),
    refreshable,
  };
}

/**
 * The sign-in a failed request can offer: present when the provider's profile uses SSO,
 * so signing in again is what fixes a credential error.
 */
export function awsSsoSignInHint(providerId: string | undefined, profile: string | undefined): AwsSsoSignInHint | undefined {
  if (!providerId || !resolveAwsSsoSession(profile)) return undefined;
  return { providerId, method: "AWS_SSO" };
}

// ── AWS SSO OIDC ─────────────────────────────────────────────────────────────

function oidcUrl(region: string, route: string): string {
  if (!REGION_PATTERN.test(region)) {
    throw new Error(`'${region}' is not an AWS region`);
  }
  return `https://oidc.${region}.amazonaws.com${route}`;
}

async function postJson(url: string, payload: Record<string, unknown>): Promise<JsonResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AWS_SSO_REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const text = await response.text();
    let body: Record<string, unknown> = {};
    try {
      const parsed = text ? JSON.parse(text) : {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed;
    } catch {
      body = {};
    }
    // `x-amzn-errortype` is "AuthorizationPendingException:http://…" on AWS JSON errors.
    const errorType = response.headers?.get?.("x-amzn-errortype")?.split(":")[0] || undefined;
    return { ok: response.ok, status: response.status, errorType, body };
  } finally {
    clearTimeout(timer);
  }
}

function stringField(body: Record<string, unknown>, name: string): string | undefined {
  const value = body[name];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberField(body: Record<string, unknown>, name: string): number | undefined {
  const value = body[name];
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** The OAuth error code of a failed call: the body's `error`, else the error type. */
function errorCode(response: JsonResponse): string | undefined {
  const fromBody = stringField(response.body, "error");
  if (fromBody) return fromBody;
  switch (response.errorType) {
    case "AuthorizationPendingException":
      return "authorization_pending";
    case "SlowDownException":
      return "slow_down";
    case "ExpiredTokenException":
      return "expired_token";
    case "AccessDeniedException":
      return "access_denied";
    default:
      return response.errorType;
  }
}

function describeError(response: JsonResponse): string {
  return (
    stringField(response.body, "error_description") ||
    stringField(response.body, "message") ||
    errorCode(response) ||
    `HTTP ${response.status}`
  );
}

function registrationKey(session: AwsSsoSession): string {
  return JSON.stringify([session.region, session.startUrl, session.scopes]);
}

/**
 * A client registration for the session: the one this process made, while it lasts (about
 * 90 days), else a new one. The registration the AWS CLI cached with its token is not reused:
 * that would send a secret read from a file over the network, and registering costs one call.
 */
async function clientRegistration(session: AwsSsoSession, now: number): Promise<ClientRegistration> {
  const key = registrationKey(session);
  const known = registrations.get(key);
  if (known && known.expiresAt - now > REGISTRATION_MIN_REMAINING_MS) return known;

  const response = await postJson(oidcUrl(session.region, "/client/register"), {
    clientName: `reactory-${randomBytes(4).toString("hex")}`,
    clientType: "public",
    ...(session.scopes.length > 0 ? { scopes: session.scopes } : {}),
  });
  const clientId = stringField(response.body, "clientId");
  const clientSecret = stringField(response.body, "clientSecret");
  const expiresAtSeconds = numberField(response.body, "clientSecretExpiresAt");
  if (!response.ok || !clientId || !clientSecret) {
    throw new Error(`AWS did not register the sign-in client: ${describeError(response)}`);
  }
  // Both are written to the token cache with the token, so they are held to the same shape.
  if (!TOKEN_PATTERN.test(clientId) || !TOKEN_PATTERN.test(clientSecret)) {
    throw new Error("AWS returned a sign-in client in a form the server does not recognise");
  }
  const registration = {
    clientId,
    clientSecret,
    expiresAt: expiresAtSeconds ? expiresAtSeconds * 1000 : now + 90 * 24 * 60 * 60 * 1000,
  };
  registrations.set(key, registration);
  return registration;
}

/**
 * Starts a device sign-in for `session`. A newer start for the same key replaces an older
 * one. The challenge holds only what the user needs to see.
 */
export async function startAwsSsoSignIn(args: {
  key: string;
  providerId: string;
  providerName: string;
  session: AwsSsoSession;
}): Promise<ProviderSignInChallenge> {
  const { key, providerId, providerName, session } = args;
  const now = Date.now();

  let registration: ClientRegistration;
  let response: JsonResponse;
  try {
    registration = await clientRegistration(session, now);
    response = await postJson(oidcUrl(session.region, "/device_authorization"), {
      clientId: registration.clientId,
      clientSecret: registration.clientSecret,
      startUrl: session.startUrl,
    });
  } catch (error: any) {
    throw new Error(`Could not start the AWS sign-in for ${providerName}: ${error?.message || "AWS could not be reached"}.`);
  }

  const deviceCode = stringField(response.body, "deviceCode");
  const userCode = stringField(response.body, "userCode");
  const verificationUri = stringField(response.body, "verificationUri");
  if (!response.ok || !deviceCode || !userCode || !verificationUri) {
    throw new Error(`Could not start the AWS sign-in for ${providerName}: ${describeError(response)}.`);
  }

  const intervalSeconds = numberField(response.body, "interval") ?? DEFAULT_POLL_INTERVAL_SECONDS;
  const lifetimeSeconds = numberField(response.body, "expiresIn") ?? DEFAULT_DEVICE_CODE_LIFETIME_SECONDS;
  const expiresAt = now + lifetimeSeconds * 1000;

  for (const [pendingKey, pending] of pendingSignIns) {
    if (pending.expiresAt <= now) pendingSignIns.delete(pendingKey);
  }
  pendingSignIns.set(key, {
    session,
    registration,
    deviceCode,
    intervalSeconds,
    expiresAt,
    nextPollAt: now + intervalSeconds * 1000,
  });

  const verificationUriComplete = stringField(response.body, "verificationUriComplete");
  return {
    providerId,
    userCode,
    verificationUri,
    ...(verificationUriComplete ? { verificationUriComplete } : {}),
    expiresAt: new Date(expiresAt),
    intervalSeconds,
  };
}

/** Writes the token where the AWS CLI and SDK look for it, replacing the file atomically. */
async function writeCachedToken(session: AwsSsoSession, token: CachedSsoToken): Promise<void> {
  const file = ssoTokenCachePath(session);
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await fsp.writeFile(temporary, JSON.stringify(token, null, 2), { mode: 0o600 });
  await fsp.rename(temporary, file);
}

/**
 * Polls a pending sign-in once. The minimum interval is enforced here: a poll that comes
 * too early returns SLOW_DOWN without calling AWS. On success the token is written to the
 * AWS token cache and `onSignedIn` runs, so cached clients pick up the new credentials.
 */
export async function pollAwsSsoSignIn(args: {
  key: string;
  providerName: string;
  onSignedIn?: () => void;
}): Promise<ProviderSignInPollOutcome> {
  const { key, providerName, onSignedIn } = args;
  const pending = pendingSignIns.get(key);
  const now = Date.now();

  if (!pending) {
    return { state: "ERROR", message: `No AWS sign-in for ${providerName} is in progress. Start the sign-in again.` };
  }
  if (now >= pending.expiresAt) {
    pendingSignIns.delete(key);
    return { state: "EXPIRED", message: `The AWS sign-in code for ${providerName} expired. Start the sign-in again.` };
  }
  if (now < pending.nextPollAt) {
    return {
      state: "SLOW_DOWN",
      message: `Checking too often. Wait at least ${pending.intervalSeconds} seconds between checks.`,
    };
  }
  pending.nextPollAt = now + pending.intervalSeconds * 1000;

  let response: JsonResponse;
  try {
    response = await postJson(oidcUrl(pending.session.region, "/token"), {
      clientId: pending.registration.clientId,
      clientSecret: pending.registration.clientSecret,
      grantType: DEVICE_CODE_GRANT,
      deviceCode: pending.deviceCode,
    });
  } catch {
    // The device code stays valid: a network blip should not end the sign-in.
    return { state: "PENDING" };
  }

  const accessToken = stringField(response.body, "accessToken");
  if (!response.ok || !accessToken) {
    switch (errorCode(response)) {
      case "authorization_pending":
        return { state: "PENDING" };
      case "slow_down":
        pending.intervalSeconds += SLOW_DOWN_INCREMENT_SECONDS;
        pending.nextPollAt = Date.now() + pending.intervalSeconds * 1000;
        return {
          state: "SLOW_DOWN",
          message: `AWS asked to check less often (every ${pending.intervalSeconds} seconds).`,
        };
      case "expired_token":
        pendingSignIns.delete(key);
        return { state: "EXPIRED", message: `The AWS sign-in code for ${providerName} expired. Start the sign-in again.` };
      case "access_denied":
        pendingSignIns.delete(key);
        return { state: "DENIED", message: `The AWS sign-in for ${providerName} was declined.` };
      default:
        pendingSignIns.delete(key);
        return { state: "ERROR", message: `The AWS sign-in for ${providerName} failed: ${describeError(response)}.` };
    }
  }

  if (pendingSignIns.get(key) !== pending) {
    return { state: "ERROR", message: `The AWS sign-in for ${providerName} was replaced by a newer one.` };
  }
  pendingSignIns.delete(key);

  // Only a value with the shape of a token is written: the file's path comes from the config,
  // and its content is these checked fields, never the response as given.
  const lifetimeSeconds = Math.min(numberField(response.body, "expiresIn") ?? 3600, MAX_TOKEN_LIFETIME_SECONDS);
  const refreshToken = stringField(response.body, "refreshToken");
  if (!TOKEN_PATTERN.test(accessToken) || (refreshToken !== undefined && !TOKEN_PATTERN.test(refreshToken))) {
    return { state: "ERROR", message: `AWS returned a sign-in for ${providerName} in a form the server does not recognise. Try again.` };
  }
  try {
    await writeCachedToken(pending.session, {
      startUrl: pending.session.startUrl,
      region: pending.session.region,
      accessToken,
      expiresAt: new Date(Date.now() + lifetimeSeconds * 1000).toISOString(),
      clientId: pending.registration.clientId,
      clientSecret: pending.registration.clientSecret,
      registrationExpiresAt: new Date(pending.registration.expiresAt).toISOString(),
      ...(refreshToken ? { refreshToken } : {}),
    });
  } catch (error: any) {
    return {
      state: "ERROR",
      message: `Signed in to AWS, but the server could not save the sign-in (${error?.code || "write failed"}).`,
    };
  }
  onSignedIn?.();
  return { state: "COMPLETE" };
}
