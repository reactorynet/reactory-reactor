import type http from 'http';
import { EventEmitter } from 'events';
import { RawData, WebSocket, WebSocketServer } from 'ws';
import logger from '@reactory/server-core/logging';
import {
  CHROME_BRIDGE_DEFAULTS,
  CHROME_BRIDGE_PATH,
  CHROME_BRIDGE_PROTOCOL_VERSION,
  ChromeBridgeCapabilities,
  ChromeBridgeCommandMessage,
  ChromeBridgeErrorCode,
  ChromeBridgeHelloMessage,
  ChromeBridgeInboundMessage,
  ChromeBridgeLimits,
  ChromeBridgeOutboundMessage,
  ChromeBridgePolicy,
  ChromeBridgeWelcomeMessage,
} from './protocol';

/**
 * A live extension connection.
 *
 * One `deviceId` has at most one connection. A second `hello` for the same
 * device supersedes the first (the old socket is closed with 4004).
 */
export interface IChromeBridgeConnection {
  deviceId: string;
  userId: string;
  ws: WebSocket;
  connectedAt: number;
  lastSeenAt: number;
  capabilities?: ChromeBridgeCapabilities;
  pending: Map<
    number,
    {
      method: string;
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >;
  nextId: number;
}

export interface ChromeBridgeGatewayOptions {
  /** Resolve a device token. Called on every `hello`; return null to reject. */
  authenticate: (deviceId: string, token: string) => Promise<{ userId: string } | null>;
  /** Policy sent to the extension in `welcome`. Read per connection. */
  policy: () => ChromeBridgePolicy;
  /** Limits sent to the extension in `welcome`. Read per connection. */
  limits: () => ChromeBridgeLimits;
  /** Path the gateway owns. Defaults to `/reactor-chrome/bridge`. */
  path?: string;
  helloTimeoutMs?: number;
  commandTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  /** Called when a device authenticates (`helloe` accepted, `welcome` sent). */
  onDeviceConnected?: (deviceId: string, userId: string, capabilities?: ChromeBridgeCapabilities) => void;
  /** Called when a device's socket closes. */
  onDeviceDisconnected?: (deviceId: string, reason: string) => void;
}

export class ChromeBridgeError extends Error {
  code: ChromeBridgeErrorCode;

  constructor(code: ChromeBridgeErrorCode, message: string) {
    super(message);
    this.name = 'ChromeBridgeError';
    this.code = code;
  }
}

/**
 * The server's WebSocket endpoint for the Chrome Browser Bridge.
 *
 *   httpServer 'upgrade' on /reactor-chrome/bridge
 *        → hello { deviceId, token }        (verified by `authenticate`)
 *        → welcome { protocol, policy, limits }
 *        → command { id, method, params }   (server → extension)
 *        → result  { id, ok, result|error } (extension → server)
 *        → event   { method, params }       (unsolicited, e.g. cdp.event)
 *
 * The gateway owns no policy of its own — it calls back into
 * `ReactorChromeBridgeService` for authenticate/policy/limits. That keeps the
 * transport testable without Mongo or the rest of the server.
 */
export class ChromeBridgeGateway extends EventEmitter {
  private readonly options: ChromeBridgeGatewayOptions;
  private readonly path: string;
  private readonly helloTimeoutMs: number;
  private readonly commandTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;

  private wss: WebSocketServer | null = null;
  private httpServer: http.Server | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private connections = new Map<string, IChromeBridgeConnection>();
  private upgradeListener: ((req: http.IncomingMessage, socket: any, head: Buffer) => void) | null = null;

  constructor(options: ChromeBridgeGatewayOptions) {
    super();
    this.options = options;
    this.path = options.path || CHROME_BRIDGE_PATH;
    this.helloTimeoutMs = options.helloTimeoutMs ?? CHROME_BRIDGE_DEFAULTS.helloTimeoutMs;
    this.commandTimeoutMs = options.commandTimeoutMs ?? CHROME_BRIDGE_DEFAULTS.commandTimeoutMs;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? CHROME_BRIDGE_DEFAULTS.heartbeatIntervalMs;
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

  /**
   * Take over `upgrade` for `this.path` on the given HTTP server.
   *
   * We do NOT destroy sockets for other paths — other WebSocket endpoints on the
   * same server may register their own upgrade listeners.
   */
  attach(httpServer: http.Server): void {
    if (this.httpServer) {
      this.detach();
    }
    this.httpServer = httpServer;
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });

    this.upgradeListener = (req, socket, head) => {
      let pathname: string;
      try {
        pathname = new URL(req.url || '/', 'http://localhost').pathname;
      } catch {
        return;
      }
      if (pathname !== this.path) {
        // Another endpoint may own this path — do not touch its socket. But if
        // we are the only upgrade listener, Node no longer auto-closes a
        // request it was never given a listener for, so close it ourselves
        // instead of leaving it dangling.
        if (this.httpServer && this.httpServer.listenerCount('upgrade') <= 1) {
          try {
            socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
          } catch {
            /* noop */
          }
          try {
            socket.destroy();
          } catch {
            /* noop */
          }
        }
        return;
      }
      this.wss!.handleUpgrade(req, socket, head, (ws: WebSocket) => this.handleConnection(ws));
    };

    httpServer.on('upgrade', this.upgradeListener);
    this.startHeartbeat();
    logger.info(`[ChromeBridgeGateway] attached on ${this.path}`);
  }

  /** Detach the gateway, close every connection and the WS server. */
  detach(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const conn of this.connections.values()) {
      this.failPending(conn, new ChromeBridgeError('NOT_CONNECTED', 'gateway shutting down'));
      try {
        conn.ws.close(1001, 'gateway shutting down');
      } catch {
        /* noop */
      }
    }
    this.connections.clear();

    if (this.httpServer && this.upgradeListener) {
      this.httpServer.removeListener('upgrade', this.upgradeListener);
    }
    this.upgradeListener = null;
    this.httpServer = null;

    if (this.wss) {
      try {
        this.wss.close();
      } catch {
        /* noop */
      }
      this.wss = null;
    }
  }

  // ── queries ──────────────────────────────────────────────────────────────

  isConnected(deviceId: string): boolean {
    const conn = this.connections.get(deviceId);
    return !!conn && conn.ws.readyState === WebSocket.OPEN;
  }

  connectedDeviceIds(): string[] {
    return [...this.connections.keys()];
  }

  connectionFor(deviceId: string): IChromeBridgeConnection | undefined {
    return this.connections.get(deviceId);
  }

  /** Close a device's live connection (revocation, policy). */
  disconnectDevice(deviceId: string, code = 4005, reason = 'disconnected'): boolean {
    const conn = this.connections.get(deviceId);
    if (!conn) return false;
    try {
      conn.ws.close(code, reason);
    } catch {
      /* noop */
    }
    this.dropConnection(conn, reason);
    return true;
  }

  // ── command RPC ──────────────────────────────────────────────────────────

  /** Send an extension-level command and resolve with the extension's `result`. */
  sendCommand<T = unknown>(
    deviceId: string,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<T> {
    const conn = this.connections.get(deviceId);
    if (!conn || conn.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(
        new ChromeBridgeError('NOT_CONNECTED', `Chrome device "${deviceId}" is not connected`),
      );
    }

    const id = conn.nextId++;
    const effectiveTimeout = timeoutMs ?? this.commandTimeoutMs;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        conn.pending.delete(id);
        reject(new ChromeBridgeError('TIMEOUT', `${method} timed out after ${effectiveTimeout}ms`));
      }, effectiveTimeout);
      // Do not keep the process alive just for a command timeout.
      if (typeof timer.unref === 'function') timer.unref();

      conn.pending.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      const msg: ChromeBridgeCommandMessage = { v: 1, type: 'command', id, method, params };
      try {
        conn.ws.send(JSON.stringify(msg));
      } catch (err) {
        conn.pending.delete(id);
        clearTimeout(timer);
        reject(new ChromeBridgeError('INTERNAL', `failed to send ${method}: ${(err as Error)?.message}`));
      }
    });
  }

  // ── connection handling ──────────────────────────────────────────────────

  private handleConnection(ws: WebSocket): void {
    let conn: IChromeBridgeConnection | null = null;
    let helloInFlight = false;

    const helloDeadline = setTimeout(() => {
      if (!conn) {
        try {
          ws.close(4001, 'hello timeout');
        } catch {
          /* noop */
        }
      }
    }, this.helloTimeoutMs);
    if (typeof helloDeadline.unref === 'function') helloDeadline.unref();

    ws.on('message', (raw: RawData) => {
      if (conn) {
        this.handleAuthedMessage(conn, raw);
        return;
      }

      // Pre-auth: the only acceptable frame is `hello`.
      let msg: ChromeBridgeInboundMessage;
      try {
        msg = JSON.parse(raw.toString()) as ChromeBridgeInboundMessage;
      } catch {
        return; // malformed frame — ignore
      }
      if (!msg || typeof msg !== 'object' || msg.type !== 'hello' || helloInFlight) return;

      helloInFlight = true;
      clearTimeout(helloDeadline);
      void this.handleHello(ws, msg as ChromeBridgeHelloMessage).then((authed) => {
        conn = authed;
      });
    });

    ws.on('close', () => {
      clearTimeout(helloDeadline);
      const current = [...this.connections.values()].find((c) => c.ws === ws);
      if (current) {
        this.dropConnection(current, 'socket closed');
      }
    });

    ws.on('error', (err) => {
      logger.warn(`[ChromeBridgeGateway] socket error: ${(err as Error)?.message}`);
    });
  }

  private async handleHello(ws: WebSocket, msg: ChromeBridgeHelloMessage): Promise<IChromeBridgeConnection | null> {
    const deviceId = String(msg.deviceId || '');
    const token = String(msg.token || '');
    const clientProtocol = msg.capabilities?.protocol;

    if (!deviceId || !token) {
      this.sendError(ws, 'AUTH_FAILED', 'hello requires deviceId and token');
      this.closeSoon(ws, 4003, 'bad hello');
      return null;
    }

    if (clientProtocol !== CHROME_BRIDGE_PROTOCOL_VERSION) {
      this.sendError(
        ws,
        'PROTOCOL_MISMATCH',
        `protocol ${clientProtocol} is not supported; server speaks ${CHROME_BRIDGE_PROTOCOL_VERSION}`,
      );
      this.closeSoon(ws, 4002, 'protocol mismatch');
      return null;
    }

    let auth: { userId: string } | null = null;
    try {
      auth = await this.options.authenticate(deviceId, token);
    } catch (err) {
      logger.warn(`[ChromeBridgeGateway] authenticate threw: ${(err as Error)?.message}`);
    }
    if (!auth) {
      this.sendError(ws, 'AUTH_FAILED', 'device not paired or token invalid');
      this.closeSoon(ws, 4003, 'auth failed');
      return null;
    }

    // A second hello for the same device supersedes the previous socket.
    const existing = this.connections.get(deviceId);
    if (existing && existing.ws !== ws) {
      this.failPending(existing, new ChromeBridgeError('NOT_CONNECTED', 'superseded by a newer connection'));
      this.connections.delete(deviceId);
      try {
        existing.ws.close(4004, 'superseded');
      } catch {
        /* noop */
      }
    }

    const now = Date.now();
    const conn: IChromeBridgeConnection = {
      deviceId,
      userId: auth.userId,
      ws,
      connectedAt: now,
      lastSeenAt: now,
      capabilities: msg.capabilities,
      pending: new Map(),
      nextId: 1,
    };
    this.connections.set(deviceId, conn);

    const welcome: ChromeBridgeWelcomeMessage = {
      v: 1,
      type: 'welcome',
      protocol: CHROME_BRIDGE_PROTOCOL_VERSION,
      deviceId,
      policy: this.options.policy(),
      limits: this.options.limits(),
    };
    this.send(ws, welcome);

    this.emit('connected', { deviceId, userId: auth.userId, capabilities: msg.capabilities });
    if (this.options.onDeviceConnected) {
      this.options.onDeviceConnected(deviceId, auth.userId, msg.capabilities);
    }
    logger.info(`[ChromeBridgeGateway] device ${deviceId.slice(0, 8)} connected (user ${auth.userId})`);
    return conn;
  }

  private handleAuthedMessage(conn: IChromeBridgeConnection, raw: RawData): void {
    let msg: ChromeBridgeInboundMessage;
    try {
      msg = JSON.parse(raw.toString()) as ChromeBridgeInboundMessage;
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    conn.lastSeenAt = Date.now();

    switch (msg.type) {
      case 'result': {
        const pending = conn.pending.get(msg.id);
        if (!pending) return;
        conn.pending.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.ok) {
          pending.resolve(msg.result);
        } else {
          pending.reject(
            new ChromeBridgeError((msg.error?.code as ChromeBridgeErrorCode) || 'INTERNAL', msg.error?.message || 'command failed'),
          );
        }
        return;
      }
      case 'event': {
        this.emit('event', {
          deviceId: conn.deviceId,
          method: msg.method,
          params: msg.params || {},
        });
        return;
      }
      case 'pong': {
        // lastSeenAt already refreshed above
        return;
      }
      case 'ping': {
        this.send(conn.ws, { v: 1, type: 'pong', ts: msg.ts } as any);
        return;
      }
      case 'hello': {
        // A second hello on an already-authenticated socket is ignored.
        return;
      }
      default:
        return;
    }
  }

  private dropConnection(conn: IChromeBridgeConnection, reason: string): void {
    const current = this.connections.get(conn.deviceId);
    if (!current || current.ws !== conn.ws) return; // already superseded / removed
    this.connections.delete(conn.deviceId);
    this.failPending(conn, new ChromeBridgeError('NOT_CONNECTED', `connection closed: ${reason}`));
    this.emit('disconnected', { deviceId: conn.deviceId, reason });
    if (this.options.onDeviceDisconnected) {
      this.options.onDeviceDisconnected(conn.deviceId, reason);
    }
    logger.info(`[ChromeBridgeGateway] device ${conn.deviceId.slice(0, 8)} disconnected (${reason})`);
  }

  private failPending(conn: IChromeBridgeConnection, err: Error): void {
    for (const [id, pending] of conn.pending) {
      clearTimeout(pending.timer);
      conn.pending.delete(id);
      pending.reject(err);
    }
  }

  private send(ws: WebSocket, msg: ChromeBridgeOutboundMessage): void {
    try {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
    } catch {
      /* noop */
    }
  }

  private sendError(ws: WebSocket, code: ChromeBridgeErrorCode, message: string): void {
    this.send(ws, { v: 1, type: 'error', code, message });
  }

  private closeSoon(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason);
    } catch {
      /* noop */
    }
  }

  // ── heartbeat ────────────────────────────────────────────────────────────

  private startHeartbeat(): void {
    this.heartbeatTimer = setInterval(() => this.tick(), this.heartbeatIntervalMs);
    if (typeof this.heartbeatTimer.unref === 'function') this.heartbeatTimer.unref();
  }

  private tick(): void {
    const now = Date.now();
    const deadAfter = this.heartbeatIntervalMs * 3;
    for (const conn of [...this.connections.values()]) {
      if (now - conn.lastSeenAt > deadAfter) {
        logger.warn(`[ChromeBridgeGateway] device ${conn.deviceId.slice(0, 8)} silent for >${deadAfter}ms — terminating`);
        try {
          conn.ws.terminate();
        } catch {
          /* noop */
        }
        this.dropConnection(conn, 'heartbeat timeout');
        continue;
      }
      this.send(conn.ws, { v: 1, type: 'ping', ts: now });
    }
  }
}
