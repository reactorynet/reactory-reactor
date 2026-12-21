import { ChromeBridgeError } from './ChromeBridgeGateway';
import { CdpSession } from './CdpSession';
import { CHROME_BRIDGE_DEFAULTS, ChromeBridgePolicy } from './protocol';
import { assertUrlAllowed } from './urlPolicy';

/**
 * The Chrome DevTools Protocol driver.
 *
 * Owns the live `CdpSession`s (one per attached tab), routes bridge events
 * (`cdp.event`, `debugger.detached`) into the right session, and enforces the
 * server-side guardrails the transport cannot: per-device tab limit, URL
 * policy before navigation.
 *
 * It never creates a Chrome or a socket — everything goes through the injected
 * `sendCommand`, which `ReactorChromeBridgeService` wires to its gateway.
 */
export interface ChromeCdpDriverOptions {
  /** Extension-level command, bound to a device (usually service.sendCommand). */
  sendCommand: (
    deviceId: string,
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<any>;
  /** Per-device attached-tab limit; defaults to CHROME_BRIDGE_DEFAULTS.maxAttachedTabs. */
  maxAttachedTabs?: () => number;
  /** URL policy checked before navigation. */
  policy?: () => ChromeBridgePolicy;
}

export interface ChromeCdpGatewayEvent {
  deviceId: string;
  method: string;
  params?: Record<string, unknown>;
}

export interface ChromeCdpAttachOptions {
  leaseId?: string;
}

export class ChromeCdpDriver {
  private sessions = new Map<string, CdpSession>();
  /** leaseId (sessionId) → the tab keys it attached. */
  private leaseTabs = new Map<string, Set<string>>();

  private readonly options: ChromeCdpDriverOptions;

  constructor(options: ChromeCdpDriverOptions) {
    this.options = options;
  }

  static keyOf(deviceId: string, tabId: number): string {
    return `${deviceId}:${tabId}`;
  }

  private parseKey(key: string): { deviceId: string; tabId: number } | null {
    const cut = key.lastIndexOf(':');
    if (cut <= 0) return null;
    return { deviceId: key.slice(0, cut), tabId: Number(key.slice(cut + 1)) };
  }

  // ── lookups ──────────────────────────────────────────────────────────────

  getSession(deviceId: string, tabId: number): CdpSession | undefined {
    return this.sessions.get(ChromeCdpDriver.keyOf(deviceId, tabId));
  }

  /** Throws a clear error when the tab has not been attached yet. */
  requireSession(deviceId: string, tabId: number): CdpSession {
    const session = this.getSession(deviceId, tabId);
    if (!session) {
      throw new ChromeBridgeError(
        'NOT_FOUND',
        `Tab ${tabId} is not attached on device ${deviceId.slice(0, 8)}. Attach it first (chrome_select_page or chrome_navigate).`,
      );
    }
    return session;
  }

  listSessions(): CdpSession[] {
    return [...this.sessions.values()];
  }

  attachedTabIds(deviceId: string): number[] {
    return [...this.sessions.values()]
      .filter((session) => session.deviceId === deviceId && session.isAttached())
      .map((session) => session.tabId);
  }

  // ── attach / detach ──────────────────────────────────────────────────────

  async attach(
    deviceId: string,
    tabId: number,
    options: ChromeCdpAttachOptions = {},
  ): Promise<CdpSession> {
    const key = ChromeCdpDriver.keyOf(deviceId, tabId);
    const existing = this.sessions.get(key);

    if (existing?.isAttached()) {
      if (options.leaseId) this.trackLease(options.leaseId, key);
      return existing;
    }

    const session =
      existing ??
      new CdpSession({
        deviceId,
        tabId,
        send: (method, params) => this.options.sendCommand(deviceId, method, params),
      });
    if (!existing) this.sessions.set(key, session);

    const max = this.options.maxAttachedTabs?.() ?? CHROME_BRIDGE_DEFAULTS.maxAttachedTabs;
    const attachedCount = [...this.sessions.values()].filter(
      (s) => s.deviceId === deviceId && s.isAttached(),
    ).length;
    if (attachedCount >= max) {
      if (!existing) this.sessions.delete(key);
      throw new ChromeBridgeError(
        'POLICY_BLOCKED',
        `device already has ${attachedCount} attached tab(s) (max ${max}); detach one first`,
      );
    }

    try {
      await session.attach();
    } catch (err) {
      if (!existing) this.sessions.delete(key);
      throw err;
    }

    if (options.leaseId) this.trackLease(options.leaseId, key);
    return session;
  }

  async detach(deviceId: string, tabId: number): Promise<boolean> {
    const key = ChromeCdpDriver.keyOf(deviceId, tabId);
    const session = this.sessions.get(key);
    if (!session) return false;

    try {
      await session.detach();
    } catch {
      /* already gone */
    }
    this.sessions.delete(key);
    this.untrackLease(key);
    return true;
  }

  /** Detach every tab held by a lease (idle timeout / close). */
  async detachLease(leaseId: string): Promise<number> {
    const keys = this.leaseTabs.get(leaseId);
    if (!keys || keys.size === 0) {
      this.leaseTabs.delete(leaseId);
      return 0;
    }
    const all = [...keys];
    this.leaseTabs.delete(leaseId);

    let detached = 0;
    for (const key of all) {
      const parsed = this.parseKey(key);
      if (!parsed) continue;
      const session = this.sessions.get(key);
      if (!session) continue;
      try {
        await session.detach();
      } catch {
        /* noop */
      }
      this.sessions.delete(key);
      detached++;
    }
    return detached;
  }

  /** The device's socket went away — every attached session is now dead. */
  deviceDisconnected(deviceId: string): void {
    for (const [key, session] of [...this.sessions.entries()]) {
      if (session.deviceId !== deviceId) continue;
      session.markDetached('device disconnected');
      this.sessions.delete(key);
      this.untrackLease(key);
    }
  }

  // ── gateway event routing ────────────────────────────────────────────────

  /** Feed a gateway `event` payload to the matching session. */
  handleGatewayEvent(event: ChromeCdpGatewayEvent): void {
    const params = (event.params ?? {}) as Record<string, unknown>;

    if (event.method === 'cdp.event') {
      const tabId = Number(params.tabId);
      const method = String(params.method ?? '');
      if (!Number.isFinite(tabId) || !method) return;
      const session = this.sessions.get(ChromeCdpDriver.keyOf(event.deviceId, tabId));
      if (session) session.handleCdpEvent(method, (params.params ?? {}) as Record<string, unknown>);
      return;
    }

    if (event.method === 'debugger.detached') {
      const tabId = Number(params.tabId);
      if (!Number.isFinite(tabId)) return;
      const session = this.sessions.get(ChromeCdpDriver.keyOf(event.deviceId, tabId));
      if (session) session.markDetached(String(params.reason ?? 'detached'));
      return;
    }
  }

  // ── policy-guarded navigation ────────────────────────────────────────────

  /**
   * Navigate an attached tab after checking the URL against the policy. The
   * macro layer calls this rather than the session's raw `navigate`.
   */
  async navigate(
    deviceId: string,
    tabId: number,
    url: string,
    opts: { timeoutMs?: number } = {},
  ): Promise<{ url: string; title: string }> {
    const policy = this.options.policy?.();
    if (policy) assertUrlAllowed(url, policy);
    const session = this.requireSession(deviceId, tabId);
    return session.navigate(url, opts);
  }

  /** Remove every session (server shutdown). */
  dispose(): void {
    this.sessions.clear();
    this.leaseTabs.clear();
  }

  // ── lease bookkeeping ────────────────────────────────────────────────────

  private trackLease(leaseId: string, key: string): void {
    let keys = this.leaseTabs.get(leaseId);
    if (!keys) {
      keys = new Set();
      this.leaseTabs.set(leaseId, keys);
    }
    keys.add(key);
  }

  private untrackLease(key: string): void {
    for (const [leaseId, keys] of [...this.leaseTabs.entries()]) {
      keys.delete(key);
      if (keys.size === 0) this.leaseTabs.delete(leaseId);
    }
  }
}
