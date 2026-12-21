/**
 * Reactory Browser Bridge — wire protocol v1.
 *
 * Shared between the server-side gateway (`ChromeBridgeGateway`) and the MV3
 * Chrome extension that dials out to it. The extension keeps its own copy of
 * these shapes (see its `protocol.ts`); this file is the authoritative server
 * side and the shape the unit tests assert against.
 *
 * Topology (see specs/chrome-agent-toolkit-scope-and-plan.md):
 *
 *   extension (user's dedicated Chrome profile)
 *        │  wss, OUTBOUND, device token
 *        ▼
 *   /reactor-chrome/bridge  →  ChromeBridgeGateway  →  ReactorChromeBridgeService
 *
 * Messages are JSON text frames. Every frame carries `v` (protocol version) and
 * `type`. A server→extension command is correlated by a monotonically
 * increasing `id` chosen by the server.
 */

export const CHROME_BRIDGE_PATH = '/reactor-chrome/bridge';

/** Wire protocol version. Bump on any breaking message-shape change. */
export const CHROME_BRIDGE_PROTOCOL_VERSION = 1;

/** `chrome.debugger.attach` protocol-version candidates (Phase 0 finding). */
export const CHROME_DEBUGGER_PROTOCOL_VERSIONS = ['1.3', '1.2', '1.0'] as const;

export const CHROME_BRIDGE_DEFAULTS = {
  /** Time a freshly connected socket has to send `hello` before it is closed. */
  helloTimeoutMs: 15_000,
  /** Default per-command timeout. */
  commandTimeoutMs: 30_000,
  /** Server → extension ping cadence (keeps MV3 service worker alive, detects dead sockets). */
  heartbeatIntervalMs: 10_000,
  /** A lease with no activity for this long is closed and its tabs detached. */
  idleTimeoutMs: 15 * 60 * 1000,
  /** Pairing code lifetime. */
  pairingCodeTtlMs: 5 * 60 * 1000,
  /** Pairing attempts allowed per minute (brute-force guard). */
  pairingMaxAttemptsPerMinute: 10,
  /** Tabs the extension may attach a debugger to at once. */
  maxAttachedTabs: 5,
  /** Concurrent leases per user. */
  maxLeasesPerUser: 1,
  /** Commands per minute allowed on one device (REACTORY_CHROME_MAX_COMMANDS_PER_MINUTE). */
  maxCommandsPerMinute: 300,
} as const;

export type ChromeBridgeErrorCode =
  | 'AUTH_FAILED'
  | 'PROTOCOL_MISMATCH'
  | 'NOT_CONNECTED'
  | 'UNKNOWN_METHOD'
  | 'TIMEOUT'
  | 'POLICY_BLOCKED'
  | 'RATE_LIMITED'
  | 'NOT_FOUND'
  | 'INTERNAL';

/** Extension-level methods the gateway may send. `cdp` is the CDP relay. */
export const CHROME_BRIDGE_METHODS = [
  'ping',
  'tabs.list',
  'tabs.create',
  'tabs.close',
  'tabs.focus',
  'debugger.attach',
  'debugger.detach',
  'debugger.targets',
  'cdp',
] as const;

export type ChromeBridgeMethod = (typeof CHROME_BRIDGE_METHODS)[number];

export interface ChromeBridgeCapabilities {
  protocol: number;
  browser?: string;
  profile?: string;
}

export interface ChromeBridgePolicy {
  /** URL patterns the extension may attach to / navigate to. Empty = no allowlist. */
  allowedUrlPatterns: string[];
  /** URL patterns the extension must always refuse. */
  blockedUrlPatterns: string[];
}

export interface ChromeBridgeLimits {
  maxAttachedTabs: number;
}

// ── extension → server ─────────────────────────────────────────────────────

export interface ChromeBridgeHelloMessage {
  v: 1;
  type: 'hello';
  deviceId: string;
  token: string;
  capabilities?: ChromeBridgeCapabilities;
}

export interface ChromeBridgeResultMessage {
  v: 1;
  type: 'result';
  id: number;
  ok: boolean;
  result?: unknown;
  error?: { code?: string; message?: string };
}

export interface ChromeBridgeEventMessage {
  v: 1;
  type: 'event';
  method: string;
  params?: Record<string, unknown>;
}

export interface ChromeBridgePongMessage {
  v: 1;
  type: 'pong';
  ts?: number;
}

export type ChromeBridgeInboundMessage =
  | ChromeBridgeHelloMessage
  | ChromeBridgeResultMessage
  | ChromeBridgeEventMessage
  | ChromeBridgePongMessage;

// ── server → extension ─────────────────────────────────────────────────────

export interface ChromeBridgeWelcomeMessage {
  v: 1;
  type: 'welcome';
  protocol: number;
  deviceId: string;
  policy: ChromeBridgePolicy;
  limits: ChromeBridgeLimits;
}

export interface ChromeBridgeCommandMessage {
  v: 1;
  type: 'command';
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

export interface ChromeBridgePingMessage {
  v: 1;
  type: 'ping';
  ts: number;
}

export interface ChromeBridgeErrorMessage {
  v: 1;
  type: 'error';
  code: ChromeBridgeErrorCode;
  message: string;
}

export type ChromeBridgeOutboundMessage =
  | ChromeBridgeWelcomeMessage
  | ChromeBridgeCommandMessage
  | ChromeBridgePingMessage
  | ChromeBridgeErrorMessage;

// ── domain types shared by service, gateway and (later) macros ─────────────

export interface ChromeBridgeDevice {
  deviceId: string;
  userId: string;
  label: string;
  tokenHash: string;
  browser?: string;
  profile?: string;
  createdAt: Date;
  lastSeenAt?: Date;
  revokedAt?: Date;
}

export interface ChromeBridgeDeviceView {
  deviceId: string;
  label: string;
  browser?: string;
  profile?: string;
  connected: boolean;
  createdAt: string;
  lastSeenAt?: string;
}

export interface ChromeBridgeLease {
  sessionId: string;
  userId: string;
  deviceId: string;
  chatSessionId?: string;
  createdAt: Date;
  lastUsedAt: Date;
  closedAt?: Date;
}

export interface ChromeBridgePairingCode {
  code: string;
  userId: string;
  expiresAt: number;
}

export interface ChromeBridgeTab {
  id: number;
  windowId?: number;
  title?: string;
  url?: string;
  active?: boolean;
  status?: string;
}
