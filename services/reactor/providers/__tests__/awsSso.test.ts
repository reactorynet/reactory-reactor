import { createHash } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  awsSsoSignInHint,
  hasPendingAwsSsoSignIn,
  parseAwsConfig,
  pollAwsSsoSignIn,
  readAwsSsoTokenStatus,
  resetAwsSsoState,
  resolveAwsSsoSession,
  ssoTokenCachePath,
  startAwsSsoSignIn,
} from "../awsSso";

/**
 * Signing in to AWS IAM Identity Center from Reactory, so an expired SSO session no longer
 * needs `aws sso login` on the server. The result must be the token cache file the AWS CLI
 * and SDK read: the last test hands it to the SDK's own SSO token provider.
 */

const CONFIG = `
[profile bedrock]
role_arn = arn:aws:iam::111122223333:role/bedrock-access
source_profile = standard
region = eu-central-1

[profile standard]
sso_session = corp
sso_account_id = 111122223333
sso_role_name = StandardAccess
region = eu-central-1

[sso-session corp]
sso_start_url = https://corp.awsapps.com/start
sso_region = eu-central-1
sso_registration_scopes = sso:account:access

[profile legacy]
sso_start_url = https://legacy.awsapps.com/start
sso_region = us-east-1
sso_account_id = 111122223333
sso_role_name = Legacy

[profile keys]
aws_access_key_id = AKIAEXAMPLE
s3 =
  max_concurrent_requests = 10

# a comment
[profile loop-a]
source_profile = loop-b
[profile loop-b]
source_profile = loop-a
`;

type Route = (body: any) => { status?: number; body: any; errorType?: string };

let home: string;
let savedHome: string | undefined;
let savedConfigFile: string | undefined;
let routes: Record<string, Route>;
let calls: Array<{ url: string; body: any }>;
const realFetch = global.fetch;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "aws-sso-"));
  fs.mkdirSync(path.join(home, ".aws"));
  fs.writeFileSync(path.join(home, ".aws", "config"), CONFIG);
  savedHome = process.env.HOME;
  savedConfigFile = process.env.AWS_CONFIG_FILE;
  process.env.HOME = home;
  delete process.env.AWS_CONFIG_FILE;
  resetAwsSsoState();
  calls = [];
  routes = {
    "/client/register": () => ({ body: { clientId: "client-1", clientSecret: "secret-1", clientSecretExpiresAt: Math.floor(Date.now() / 1000) + 90 * 86400 } }),
    "/device_authorization": () => ({
      body: {
        deviceCode: "device-1",
        userCode: "ABCD-EFGH",
        verificationUri: "https://device.sso.eu-central-1.amazonaws.com/",
        verificationUriComplete: "https://device.sso.eu-central-1.amazonaws.com/?user_code=ABCD-EFGH",
        expiresIn: 600,
        interval: 1,
      },
    }),
    "/token": () => ({ status: 400, body: { error: "authorization_pending" } }),
  };
  global.fetch = jest.fn(async (url: any, init: any) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), body });
    const route = routes[new URL(String(url)).pathname];
    const reply = route ? route(body) : { status: 404, body: {} };
    return {
      ok: (reply.status ?? 200) < 400,
      status: reply.status ?? 200,
      headers: { get: (name: string) => (name.toLowerCase() === "x-amzn-errortype" ? reply.errorType ?? null : null) },
      text: async () => JSON.stringify(reply.body),
    } as any;
  }) as any;
});

afterEach(() => {
  global.fetch = realFetch;
  process.env.HOME = savedHome;
  if (savedConfigFile === undefined) delete process.env.AWS_CONFIG_FILE;
  else process.env.AWS_CONFIG_FILE = savedConfigFile;
  fs.rmSync(home, { recursive: true, force: true });
});

const session = () => resolveAwsSsoSession("bedrock")!;

/** Lets the next poll through the minimum interval. */
const skipInterval = () => {
  const now = Date.now();
  jest.spyOn(Date, "now").mockReturnValue(now + 60_000);
};

afterEach(() => jest.restoreAllMocks());

describe("AWS config", () => {
  it("reads profiles and sso-sessions, skipping comments and nested settings", () => {
    const config = parseAwsConfig(CONFIG);
    expect(config["profile keys"]).toEqual({ aws_access_key_id: "AKIAEXAMPLE", s3: "" });
    expect(config["sso-session corp"].sso_start_url).toBe("https://corp.awsapps.com/start");
  });

  it("follows source_profile to the SSO session, as the SDK does", () => {
    expect(resolveAwsSsoSession("bedrock")).toEqual({
      profile: "bedrock",
      sessionName: "corp",
      startUrl: "https://corp.awsapps.com/start",
      region: "eu-central-1",
      scopes: ["sso:account:access"],
    });
  });

  it("supports a legacy profile with its own start URL", () => {
    expect(resolveAwsSsoSession("legacy")).toEqual({
      profile: "legacy",
      startUrl: "https://legacy.awsapps.com/start",
      region: "us-east-1",
      scopes: [],
    });
  });

  it("finds nothing to sign in to for keys, a missing profile, a loop or no profile", () => {
    expect(resolveAwsSsoSession("keys")).toBeNull();
    expect(resolveAwsSsoSession("absent")).toBeNull();
    expect(resolveAwsSsoSession("loop-a")).toBeNull();
    expect(resolveAwsSsoSession(undefined)).toBeNull();
  });

  it("treats a start URL, region or scope that is not well formed as nothing to sign in to", () => {
    const withSession = (session: string) =>
      parseAwsConfig(`[profile p]\nsso_session = s\n[sso-session s]\n${session}\n`);
    const ok = "sso_start_url = https://corp.awsapps.com/start\nsso_region = eu-central-1";
    expect(resolveAwsSsoSession("p", withSession(ok))).not.toBeNull();
    expect(resolveAwsSsoSession("p", withSession("sso_start_url = http://corp.awsapps.com/start\nsso_region = eu-central-1"))).toBeNull();
    expect(resolveAwsSsoSession("p", withSession("sso_start_url = https://user:pw@corp.awsapps.com/start\nsso_region = eu-central-1"))).toBeNull();
    expect(resolveAwsSsoSession("p", withSession("sso_start_url = https://corp.awsapps.com/start\nsso_region = evil.example.com/x"))).toBeNull();
    expect(resolveAwsSsoSession("p", withSession(`${ok}\nsso_registration_scopes = sso:account:access, "quoted"`))).toBeNull();
    expect(resolveAwsSsoSession("p", parseAwsConfig("[profile p]\nsso_start_url = not a url\nsso_region = eu-central-1\n"))).toBeNull();
  });

  it("reads AWS_CONFIG_FILE when it is set", () => {
    const other = path.join(home, "other-config");
    fs.writeFileSync(other, "[profile x]\nsso_session = s\n[sso-session s]\nsso_start_url = https://x/start\nsso_region = eu-west-1\n");
    process.env.AWS_CONFIG_FILE = other;
    expect(resolveAwsSsoSession("x")?.region).toBe("eu-west-1");
    expect(resolveAwsSsoSession("bedrock")).toBeNull();
  });

  it("names the token cache file the way the CLI and SDK do", () => {
    const sha1 = (value: string) => createHash("sha1").update(value).digest("hex");
    expect(ssoTokenCachePath(session())).toBe(path.join(home, ".aws", "sso", "cache", `${sha1("corp")}.json`));
    expect(ssoTokenCachePath(resolveAwsSsoSession("legacy")!)).toBe(
      path.join(home, ".aws", "sso", "cache", `${sha1("https://legacy.awsapps.com/start")}.json`),
    );
  });

  it("offers a sign-in only for a profile that uses SSO", () => {
    expect(awsSsoSignInHint("bedrock-eu", "bedrock")).toEqual({ providerId: "bedrock-eu", method: "AWS_SSO" });
    expect(awsSsoSignInHint("bedrock-eu", "keys")).toBeUndefined();
    expect(awsSsoSignInHint("bedrock-eu", undefined)).toBeUndefined();
    expect(awsSsoSignInHint(undefined, "bedrock")).toBeUndefined();
  });
});

describe("token status", () => {
  const writeToken = (token: Record<string, unknown>) => {
    const file = ssoTokenCachePath(session());
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(token));
  };
  const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

  it("is signed out without a cached token", () => {
    expect(readAwsSsoTokenStatus(session())).toEqual({ signedIn: false, refreshable: false });
  });

  it("is signed in with an access token that has not expired", () => {
    writeToken({ accessToken: "a", expiresAt: inMinutes(30) });
    expect(readAwsSsoTokenStatus(session())).toMatchObject({ signedIn: true, refreshable: false });
  });

  it("is signed in with an expired access token the SDK can refresh", () => {
    writeToken({ accessToken: "a", expiresAt: inMinutes(-5), refreshToken: "r", clientId: "c", clientSecret: "s", registrationExpiresAt: inMinutes(60 * 24) });
    expect(readAwsSsoTokenStatus(session())).toMatchObject({ signedIn: true, refreshable: true });
  });

  it("is signed out with an expired token and no way to refresh it", () => {
    writeToken({ accessToken: "a", expiresAt: inMinutes(-5) });
    expect(readAwsSsoTokenStatus(session()).signedIn).toBe(false);
    writeToken({ accessToken: "a", expiresAt: inMinutes(-5), refreshToken: "r", clientId: "c", clientSecret: "s", registrationExpiresAt: inMinutes(-1) });
    expect(readAwsSsoTokenStatus(session()).signedIn).toBe(false);
  });
});

describe("device sign-in", () => {
  const start = () =>
    startAwsSsoSignIn({ key: "aws:u1:bedrock-eu", providerId: "bedrock-eu", providerName: "Amazon Bedrock (EU)", session: session() });
  const poll = (onSignedIn?: () => void) =>
    pollAwsSsoSignIn({ key: "aws:u1:bedrock-eu", providerName: "Amazon Bedrock (EU)", onSignedIn });

  it("registers a client, starts device authorization and returns only what the user needs", async () => {
    const challenge = await start();

    expect(challenge).toEqual({
      providerId: "bedrock-eu",
      userCode: "ABCD-EFGH",
      verificationUri: "https://device.sso.eu-central-1.amazonaws.com/",
      verificationUriComplete: "https://device.sso.eu-central-1.amazonaws.com/?user_code=ABCD-EFGH",
      expiresAt: expect.any(Date),
      intervalSeconds: 1,
    });
    expect(JSON.stringify(challenge)).not.toContain("device-1");
    expect(calls.map((c) => c.url)).toEqual([
      "https://oidc.eu-central-1.amazonaws.com/client/register",
      "https://oidc.eu-central-1.amazonaws.com/device_authorization",
    ]);
    expect(calls[0].body).toMatchObject({ clientType: "public", scopes: ["sso:account:access"] });
    expect(calls[1].body).toEqual({ clientId: "client-1", clientSecret: "secret-1", startUrl: "https://corp.awsapps.com/start" });
  });

  it("registers its own client rather than send the client secret the CLI cached", async () => {
    // A secret read from a file is never sent over the network.
    const file = ssoTokenCachePath(session());
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      accessToken: "old", expiresAt: new Date(Date.now() - 60_000).toISOString(),
      clientId: "cli-client", clientSecret: "cli-secret",
      registrationExpiresAt: new Date(Date.now() + 30 * 86400_000).toISOString(),
    }));

    await start();
    await start();

    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
      "/client/register",
      "/device_authorization",
      "/device_authorization",
    ]);
    expect(JSON.stringify(calls)).not.toContain("cli-secret");
    expect(calls[2].body.clientId).toBe("client-1");
  });

  it("checks AWS no sooner than the interval allows", async () => {
    await start();
    calls = [];
    expect((await poll()).state).toBe("SLOW_DOWN");
    expect(calls).toEqual([]);
  });

  it("waits while the user has not approved, and backs off when asked", async () => {
    await start();
    skipInterval();
    expect(await poll()).toEqual({ state: "PENDING" });

    routes["/token"] = () => ({ status: 400, body: {}, errorType: "SlowDownException:http://internal.amazon.com/coral/" });
    jest.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);
    const slowed = await poll();
    expect(slowed.state).toBe("SLOW_DOWN");
    expect(slowed.message).toMatch(/every 6 seconds/);
  });

  it("stores the token where the CLI and SDK read it, and lets cached clients reload", async () => {
    routes["/token"] = () => ({ body: { accessToken: "access-1", expiresIn: 3600, refreshToken: "refresh-1", tokenType: "Bearer" } });
    const onSignedIn = jest.fn();
    await start();
    skipInterval();

    expect(await poll(onSignedIn)).toEqual({ state: "COMPLETE" });

    expect(onSignedIn).toHaveBeenCalledTimes(1);
    expect(hasPendingAwsSsoSignIn("aws:u1:bedrock-eu")).toBe(false);
    const file = ssoTokenCachePath(session());
    const token = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(token).toEqual({
      startUrl: "https://corp.awsapps.com/start",
      region: "eu-central-1",
      accessToken: "access-1",
      expiresAt: expect.any(String),
      clientId: "client-1",
      clientSecret: "secret-1",
      registrationExpiresAt: expect.any(String),
      refreshToken: "refresh-1",
    });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)]);
    expect(readAwsSsoTokenStatus(session())).toMatchObject({ signedIn: true, refreshable: true });
  });

  it("reports a declined and an expired code, and forgets the sign-in", async () => {
    routes["/token"] = () => ({ status: 400, body: { error: "access_denied" } });
    await start();
    skipInterval();
    expect((await poll()).state).toBe("DENIED");
    expect(hasPendingAwsSsoSignIn("aws:u1:bedrock-eu")).toBe(false);

    jest.restoreAllMocks();
    routes["/token"] = () => ({ status: 400, body: { error: "expired_token" } });
    await start();
    skipInterval();
    expect((await poll()).state).toBe("EXPIRED");
  });

  it("writes nothing when AWS returns something that is not a token", async () => {
    routes["/token"] = () => ({ body: { accessToken: 'a"\n{"evil": true}', expiresIn: 3600 } });
    await start();
    skipInterval();

    const outcome = await poll();

    expect(outcome.state).toBe("ERROR");
    expect(fs.existsSync(ssoTokenCachePath(session()))).toBe(false);
  });

  it("refuses a client registration that is not well formed", async () => {
    routes["/client/register"] = () => ({ body: { clientId: "c d", clientSecret: "s", clientSecretExpiresAt: 0 } });
    await expect(start()).rejects.toThrow(/form the server does not recognise/);
  });

  it("keeps waiting through a network failure", async () => {
    await start();
    skipInterval();
    (global.fetch as jest.Mock).mockRejectedValueOnce(new Error("socket hang up"));
    expect(await poll()).toEqual({ state: "PENDING" });
    expect(hasPendingAwsSsoSignIn("aws:u1:bedrock-eu")).toBe(true);
  });

  it("says when there is nothing to poll", async () => {
    expect(await poll()).toMatchObject({ state: "ERROR", message: expect.stringMatching(/No AWS sign-in/) });
  });

  it("explains a failed start without leaking a secret", async () => {
    routes["/device_authorization"] = () => ({ status: 400, body: { error: "invalid_request", error_description: "Invalid start URL" } });
    await expect(start()).rejects.toThrow("Could not start the AWS sign-in for Amazon Bedrock (EU): Invalid start URL.");
  });

  it("writes a token the AWS SDK's own SSO token provider accepts", async () => {
    routes["/token"] = () => ({ body: { accessToken: "access-sdk", expiresIn: 3600, refreshToken: "refresh-sdk" } });
    await start();
    skipInterval();
    await poll();
    jest.restoreAllMocks();

    // The provider the SDK uses for an `sso_session` profile reads the cache file directly.
    const { fromSso } = jest.requireActual("@aws-sdk/token-providers");
    const token = await fromSso({ profile: "standard" })();
    expect(token.token).toBe("access-sdk");
    expect(token.expiration.getTime()).toBeGreaterThan(Date.now());
  });
});
