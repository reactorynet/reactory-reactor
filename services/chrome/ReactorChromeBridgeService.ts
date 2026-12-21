import Reactory from '@reactorynet/reactory-core';
import type http from 'http';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { v4 as uuid } from 'uuid';
import { service } from '@reactory/server-core/application/decorators/service';
import logger from '@reactory/server-core/logging';
import ChromeBridgeDeviceModel from '../../models/ChromeBridgeDevice';
import { ChromeBridgeError, ChromeBridgeGateway } from './ChromeBridgeGateway';
import { ChromeCdpDriver } from './ChromeCdpDriver';
import { PairingCodeStore } from './PairingCodeStore';
import {
  CHROME_BRIDGE_DEFAULTS,
  ChromeBridgeDeviceView,
  ChromeBridgeLease,
  ChromeBridgeLimits,
  ChromeBridgePolicy,
  ChromeBridgeTab,
} from './protocol';

export const CHROME_BRIDGE_SERVICE_ID = 'reactor.ReactorChromeBridgeService@1.0.0';

/** URL schemes the extension must never attach to. */
const DEFAULT_BLOCKED_URL_PATTERNS = [
  'chrome://*',
  'chrome-extension://*',
  'devtools://*',
  'view-source:*',
  'file:*',
];

export interface ChromeBridgePairInput {
  deviceId?: string;
  label?: string;
  browser?: string;
  profile?: string;
}

export interface ChromeBridgePairResult {
  deviceId: string;
  userId: string;
  token: string;
  label: string;
}

export interface ChromeBridgeOpenSessionArgs {
  userId: string;
  deviceId: string;
  chatSessionId?: string;
}

export interface ChromeBridgeSessionView extends ChromeBridgeLease {
  connected: boolean;
}

export interface ChromeBridgeGatewayEvent {
  deviceId: string;
  method: string;
  params: Record<string, unknown>;
}

const hashToken = (token: string): string =>
  createHash('sha256').update(String(token)).digest('hex');

const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

/**
 * reactor.ReactorChromeBridgeService@1.0.0
 *
 * Owns the Chrome Browser Bridge: paired devices, the WebSocket gateway's
 * lifetime, session leases and the policy the extension is given.
 *
 * The extension is the untrusted half: it connects outbound with a device token
 * (one device — one user), receives the URL policy in `welcome`, and relays CDP
 * for the tabs it is asked to attach to. No inbound port is opened on the user's
 * machine.
 *
 * Design notes
 * ────────────
 * • Device tokens are stored as sha256 hashes; the plaintext is shown once by
 *   `pairDevice` and never persisted.
 * • Leases live in memory. A server restart closes them all (the CDP driver
 *   holds the attached-tab state anyway).
 * • Pairing codes are one-time, 6 digits, 5 minute TTL (see PairingCodeStore);
 *   pairing attempts are rate limited per minute.
 * • Nothing here launches a browser. `attachGateway` only wires the WS upgrade
 *   listener into the HTTP server that already exists.
 */
@service({
  id: CHROME_BRIDGE_SERVICE_ID,
  nameSpace: 'reactor',
  name: 'ReactorChromeBridgeService',
  version: '1.0.0',
  description:
    'Chrome Browser Bridge: paired Chrome devices, WebSocket gateway, leases and URL policy for the chrome_* agent tools.',
  serviceType: 'data',
  lifeCycle: 'singleton',
  dependencies: [],
})
export default class ReactorChromeBridgeService {
  context: Reactory.Server.IReactoryContext;
  nameSpace = 'reactor';
  name = 'ReactorChromeBridgeService';
  version = '1.0.0';

  /** The WS gateway, created by the middleware on server start. */
  gateway: ChromeBridgeGateway | null = null;

  /** In-memory one-time pairing codes (see PairingCodeStore). */
  pairingStore: PairingCodeStore = new PairingCodeStore();

  /**
   * The CDP driver: per-tab sessions on top of the bridge. Created eagerly;
   * sessions are only created when a tab is attached. The driver is stateless
   * until then, so a fresh instance per singleton is safe.
   */
  cdp: ChromeCdpDriver = new ChromeCdpDriver({
    sendCommand: (deviceId, method, params, timeoutMs) =>
      this.sendCommand(deviceId, method, params, timeoutMs),
    maxAttachedTabs: () => this.getLimits().maxAttachedTabs,
    policy: () => this.getPolicy(),
  });

  /** In-memory session leases. */
  private leases = new Map<string, ChromeBridgeLease>();

  private idleTimer: NodeJS.Timeout | null = null;
  private pairingAttempts = new Map<string, number[]>();
  /** Sliding window of command timestamps per device (REACTORY_CHROME_MAX_COMMANDS_PER_MINUTE). */
  private commandTimestamps = new Map<string, number[]>();

  /** Overridable clock — tests pin it. */
  now: () => number = () => Date.now();

  // ── audit ────────────────────────────────────────────────────────────────

  /**
   * Write a Chrome bridge event to the platform audit log (core.ReactoryAuditService).
   *
   * Fire-and-forget: an audit write must never break (or slow down) a bridge call.
   * The context may be absent in unit tests, or the audit service may not be
   * registered in a trimmed deployment — both are no-ops.
   */
  private audit(params: {
    action: string;
    userId?: string;
    deviceId?: string;
    sessionId?: string;
    metadata?: Record<string, unknown>;
    success?: boolean;
    errorMessage?: string;
  }): Promise<void> {
    return (async () => {
      try {
        const context = this.context as any;
        const auditService = context?.getService?.('core.ReactoryAuditService@1.0.0');
        if (!auditService || typeof auditService.logAuditEvent !== 'function') return;
        await auditService.logAuditEvent({
          action: params.action,
          source: 'reactor-chrome-bridge',
          user: params.userId,
          actorType: 'user',
          actorId: params.userId,
          resourceType: 'chrome-bridge',
          resourceId: params.deviceId ?? params.sessionId,
          eventType: 'access',
          metadata: {
            ...(params.deviceId ? { deviceId: params.deviceId } : {}),
            ...(params.sessionId ? { sessionId: params.sessionId } : {}),
            ...(params.metadata ?? {}),
          },
          success: params.success !== false,
          ...(params.errorMessage ? { errorMessage: params.errorMessage } : {}),
          moduleName: 'reactory-reactor',
          moduleVersion: '1.0.0',
        });
      } catch (err) {
        logger.warn(`[ChromeBridge] audit write failed: ${(err as Error)?.message}`);
      }
    })();
  }

  // ── command rate limit ──────────────────────────────────────────────────

  private getMaxCommandsPerMinute(): number {
    const parsed = Number(process.env.REACTORY_CHROME_MAX_COMMANDS_PER_MINUTE);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : CHROME_BRIDGE_DEFAULTS.maxCommandsPerMinute;
  }

  /** Sliding-window limit: throw RATE_LIMITED when the device exceeded commands/minute. */
  private assertCommandRateLimit(deviceId: string): void {
    const now = this.now();
    const recent = (this.commandTimestamps.get(deviceId) ?? []).filter((ts) => now - ts < 60_000);
    const max = this.getMaxCommandsPerMinute();
    if (recent.length >= max) {
      this.commandTimestamps.set(deviceId, recent);
      throw new ChromeBridgeError(
        'RATE_LIMITED',
        `too many commands on this Chrome device (${max}/min); wait a moment`,
      );
    }
    recent.push(now);
    this.commandTimestamps.set(deviceId, recent);
  }

  // ── policy ───────────────────────────────────────────────────────────────

  private envList(name: string): string[] | undefined {
    const raw = process.env[name];
    if (!raw) return undefined;
    return raw
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
  }

  /** URL policy sent to the extension in `welcome` and enforced server-side. */
  getPolicy(): ChromeBridgePolicy {
    const allowed = this.envList('REACTORY_CHROME_ALLOWED_URL_PATTERNS') ?? [];
    const blocked = this.envList('REACTORY_CHROME_BLOCKED_URL_PATTERNS') ?? [...DEFAULT_BLOCKED_URL_PATTERNS];
    return { allowedUrlPatterns: allowed, blockedUrlPatterns: blocked };
  }

  /** Limits sent to the extension in `welcome`. */
  getLimits(): ChromeBridgeLimits {
    const parsed = Number(process.env.REACTORY_CHROME_MAX_ATTACHED_TABS);
    return {
      maxAttachedTabs:
        Number.isFinite(parsed) && parsed > 0 ? parsed : CHROME_BRIDGE_DEFAULTS.maxAttachedTabs,
    };
  }

  private getIdleTimeoutMs(): number {
    const parsed = Number(process.env.REACTORY_CHROME_IDLE_TIMEOUT_MS);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : CHROME_BRIDGE_DEFAULTS.idleTimeoutMs;
  }

  private getMaxLeasesPerUser(): number {
    const parsed = Number(process.env.REACTORY_CHROME_MAX_LEASES_PER_USER);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : CHROME_BRIDGE_DEFAULTS.maxLeasesPerUser;
  }

  // ── pairing ──────────────────────────────────────────────────────────────

  /** Mint a pairing code for a signed-in user. */
  issuePairingCode(userId: string): { code: string; expiresAt: string } {
    const entry = this.pairingStore.issue(String(userId));
    return { code: entry.code, expiresAt: new Date(entry.expiresAt).toISOString() };
  }

  private assertPairRateLimit(key: string): void {
    const now = this.now();
    const recent = (this.pairingAttempts.get(key) ?? []).filter((ts) => now - ts < 60_000);
    if (recent.length >= CHROME_BRIDGE_DEFAULTS.pairingMaxAttemptsPerMinute) {
      throw new ChromeBridgeError('RATE_LIMITED', 'too many pairing attempts; try again in a minute');
    }
    recent.push(now);
    this.pairingAttempts.set(key, recent);
  }

  /**
   * Swap a pairing code for a device token. The extension calls this with the
   * code the user typed into its popup. Returns the plaintext token once.
   */
  async pairDevice(
    code: string,
    input: ChromeBridgePairInput = {},
    options: { attemptKey?: string } = {},
  ): Promise<ChromeBridgePairResult> {
    this.assertPairRateLimit(options.attemptKey || 'global');

    const userId = this.pairingStore.consume(String(code || ''));
    if (!userId) {
      throw new ChromeBridgeError('AUTH_FAILED', 'pairing code is invalid or has expired');
    }

    const label = String(input.label || 'Chrome').slice(0, 80);
    let deviceId =
      input.deviceId && DEVICE_ID_PATTERN.test(String(input.deviceId)) ? String(input.deviceId) : uuid();

    const existing = await ChromeBridgeDeviceModel.findOne({ deviceId }).lean();
    if (existing && String(existing.userId) !== String(userId)) {
      // The extension proposed a device id that belongs to another user.
      // Mint a fresh one rather than hijacking the record.
      deviceId = uuid();
    }

    const token = randomBytes(32).toString('hex');
    const tokenHash = hashToken(token);

    await ChromeBridgeDeviceModel.findOneAndUpdate(
      { deviceId },
      {
        $set: {
          userId: String(userId),
          deviceId,
          label,
          tokenHash,
          browser: input.browser ? String(input.browser).slice(0, 200) : undefined,
          profile: input.profile ? String(input.profile).slice(0, 120) : undefined,
          revokedAt: null,
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );

    logger.info(`[ChromeBridge] device ${deviceId.slice(0, 8)} paired for user ${userId}`);
    void this.audit({
      action: 'chrome-bridge.device.pair',
      userId: String(userId),
      deviceId,
      metadata: { label },
    });

    return { deviceId, userId: String(userId), token, label };
  }

  /** Verify a device token for the gateway's `hello`. */
  async authenticateDevice(deviceId: string, token: string): Promise<{ userId: string } | null> {
    if (!deviceId || !token) return null;
    let device: any;
    try {
      device = await ChromeBridgeDeviceModel.findOne({ deviceId }).lean();
    } catch (err) {
      logger.warn(`[ChromeBridge] authenticateDevice lookup failed: ${(err as Error)?.message}`);
      return null;
    }
    if (!device || device.revokedAt) return null;

    const expected = Buffer.from(String(device.tokenHash || ''), 'hex');
    const actual = Buffer.from(hashToken(token), 'hex');
    if (expected.length === 0 || expected.length !== actual.length) return null;
    if (!timingSafeEqual(expected, actual)) return null;

    try {
      await ChromeBridgeDeviceModel.updateOne({ deviceId }, { $set: { lastSeenAt: new Date() } });
    } catch {
      /* non-fatal */
    }
    void this.audit({ action: 'chrome-bridge.device.connect', userId: String(device.userId), deviceId });
    return { userId: String(device.userId) };
  }

  /** Devices a user has paired (revoked ones excluded). */
  async listDevices(userId: string): Promise<ChromeBridgeDeviceView[]> {
    const devices = await ChromeBridgeDeviceModel.find({ userId: String(userId), revokedAt: null })
      .sort({ createdAt: -1 })
      .lean();

    return devices.map((d: any) => ({
      deviceId: d.deviceId,
      label: d.label || 'Chrome',
      browser: d.browser || undefined,
      profile: d.profile || undefined,
      connected: this.gateway?.isConnected(d.deviceId) ?? false,
      createdAt: new Date(d.createdAt || Date.now()).toISOString(),
      lastSeenAt: d.lastSeenAt ? new Date(d.lastSeenAt).toISOString() : undefined,
    }));
  }

  /** Revoke a device; a live connection is closed immediately. */
  async revokeDevice(userId: string, deviceId: string): Promise<boolean> {
    const result = await ChromeBridgeDeviceModel.updateOne(
      { userId: String(userId), deviceId, revokedAt: null },
      { $set: { revokedAt: new Date() } },
    );
    if ((result?.modifiedCount ?? 0) === 0) return false;
    this.gateway?.disconnectDevice(deviceId, 4005, 'device revoked');
    void this.audit({ action: 'chrome-bridge.device.revoke', userId: String(userId), deviceId });
    return true;
  }

  // ── gateway ──────────────────────────────────────────────────────────────

  /**
   * Wire the WebSocket gateway into the HTTP server's `upgrade` event. Idempotent.
   * Called from `middleware/chrome/ChromeBridgeMiddleware` at server start.
   */
  attachGateway(httpServer: http.Server): ChromeBridgeGateway {
    if (this.gateway) return this.gateway;

    this.gateway = new ChromeBridgeGateway({
      authenticate: (deviceId, token) => this.authenticateDevice(deviceId, token),
      policy: () => this.getPolicy(),
      limits: () => this.getLimits(),
      onDeviceDisconnected: (deviceId, reason) => {
        logger.info(`[ChromeBridge] device ${deviceId.slice(0, 8)} went away: ${reason}`);
      },
    });
    // Route extension events into the CDP driver and clean up on lifecycle edges.
    this.gateway.on('event', (event: any) => this.cdp.handleGatewayEvent(event));
    this.gateway.on('disconnected', ({ deviceId }: any) => this.cdp.deviceDisconnected(deviceId));
    this.gateway.on('lease.closed', (lease: any) => {
      void this.cdp.detachLease(lease.sessionId).catch((err) =>
        logger.warn(
          `[ChromeBridge] detachLease(${lease.sessionId}) failed: ${(err as Error)?.message}`,
        ),
      );
    });

    this.gateway.attach(httpServer);
    this.ensureIdleTimer();
    return this.gateway;
  }

  detachGateway(): void {
    this.cdp.dispose();
    this.gateway?.detach();
    this.gateway = null;
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
  }

  /** Send an extension-level command to a connected device. */
  async sendCommand<T = unknown>(
    deviceId: string,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<T> {
    if (!this.gateway) {
      throw new ChromeBridgeError('NOT_CONNECTED', 'Chrome bridge gateway is not attached');
    }
    this.assertCommandRateLimit(deviceId);

    const started = this.now();
    try {
      const result = await this.gateway.sendCommand<T>(deviceId, method, params, timeoutMs);
      void this.audit({
        action: 'chrome-bridge.command',
        deviceId,
        metadata: { method, durationMs: this.now() - started },
      });
      return result;
    } catch (err) {
      void this.audit({
        action: 'chrome-bridge.command',
        deviceId,
        metadata: { method, durationMs: this.now() - started },
        success: false,
        errorMessage: (err as Error)?.message,
      });
      throw err;
    }
  }

  /** Convenience: list tabs on a connected device. */
  async listTabs(deviceId: string): Promise<ChromeBridgeTab[]> {
    const result = await this.sendCommand<{ tabs: ChromeBridgeTab[] }>(deviceId, 'tabs.list');
    return result?.tabs ?? [];
  }

  /** The gateway's event emitter (cdp.event, lease.closed, connected, …). */
  events(): ChromeBridgeGateway | null {
    return this.gateway;
  }

  // ── leases (sessions) ────────────────────────────────────────────────────

  private ensureIdleTimer(): void {
    if (this.idleTimer) return;
    this.idleTimer = setInterval(() => this.sweepIdleLeases(), 60_000);
    if (typeof this.idleTimer.unref === 'function') this.idleTimer.unref();
  }

  /**
   * Open a lease on a paired device. Phase 1 allows one live lease per user
   * (REACTORY_CHROME_MAX_LEASES_PER_USER, default 1).
   */
  async openSession(args: ChromeBridgeOpenSessionArgs): Promise<ChromeBridgeLease> {
    const { userId, deviceId, chatSessionId } = args;

    const device = await ChromeBridgeDeviceModel.findOne({
      deviceId,
      userId: String(userId),
      revokedAt: null,
    }).lean();
    if (!device) {
      throw new ChromeBridgeError('NOT_FOUND', 'no such device for this user');
    }

    const active = this.listSessions(userId).filter((lease) => !lease.closedAt);
    const max = this.getMaxLeasesPerUser();
    if (active.length >= max) {
      throw new ChromeBridgeError(
        'POLICY_BLOCKED',
        `a Chrome session is already open (${active[0].sessionId}); close it first`,
      );
    }

    const now = new Date(this.now());
    const lease: ChromeBridgeLease = {
      sessionId: uuid(),
      userId: String(userId),
      deviceId,
      chatSessionId,
      createdAt: now,
      lastUsedAt: now,
    };
    this.leases.set(lease.sessionId, lease);
    this.ensureIdleTimer();
    void this.audit({
      action: 'chrome-bridge.session.open',
      userId: String(userId),
      deviceId,
      sessionId: lease.sessionId,
      metadata: { ...(chatSessionId ? { chatSessionId } : {}) },
    });
    return lease;
  }

  /** Close a lease. When `userId` is given the caller must own it. */
  async closeSession(sessionId: string, userId?: string): Promise<boolean> {
    const lease = this.leases.get(sessionId);
    if (!lease || lease.closedAt) return false;
    if (userId && lease.userId !== String(userId)) return false;

    lease.closedAt = new Date(this.now());
    this.leases.delete(sessionId);

    // Let the CDP driver (and anything else) detach the tabs this lease held.
    this.gateway?.emit('lease.closed', lease);
    void this.audit({
      action: 'chrome-bridge.session.close',
      userId: lease.userId,
      deviceId: lease.deviceId,
      sessionId,
    });
    return true;
  }

  getSession(sessionId: string): ChromeBridgeLease | undefined {
    const lease = this.leases.get(sessionId);
    return lease && !lease.closedAt ? lease : undefined;
  }

  /** Touch a lease so the idle sweep does not close it. */
  touchSession(sessionId: string): void {
    const lease = this.leases.get(sessionId);
    if (lease) lease.lastUsedAt = new Date(this.now());
  }

  listSessions(userId: string): ChromeBridgeLease[] {
    return [...this.leases.values()].filter(
      (lease) => lease.userId === String(userId) && !lease.closedAt,
    );
  }

  private sweepIdleLeases(): void {
    const timeout = this.getIdleTimeoutMs();
    const now = this.now();
    for (const lease of [...this.leases.values()]) {
      if (now - lease.lastUsedAt.getTime() > timeout) {
        lease.closedAt = new Date(now);
        this.leases.delete(lease.sessionId);
        this.gateway?.emit('lease.closed', lease);
        void this.audit({
          action: 'chrome-bridge.session.expire',
          userId: lease.userId,
          deviceId: lease.deviceId,
          sessionId: lease.sessionId,
        });
        logger.info(`[ChromeBridge] lease ${lease.sessionId} closed after idle timeout`);
      }
    }
  }

  /** Close everything (server shutdown). */
  onShutdown(): void {
    this.detachGateway();
    this.leases.clear();
  }
}
