import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import http from 'http';
import net from 'net';
import { AddressInfo } from 'net';
import { WebSocket } from 'ws';

jest.mock('@reactory/server-core/logging', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { ChromeBridgeGateway, ChromeBridgeError } from '../../services/chrome/ChromeBridgeGateway';
import { CHROME_BRIDGE_PATH } from '../../services/chrome/protocol';

// ── helpers ────────────────────────────────────────────────────────────────

const DEVICE_ID = 'device-aaaaaaaa';
const TOKEN = 'good-token';
const USER_ID = 'user-1';

type Waiter = { predicate: (msg: any) => boolean; resolve: (msg: any) => void; reject: (err: Error) => void };

/**
 * A fake extension: a real WebSocket client that speaks protocol v1.
 * Messages are buffered so a waiter never misses a frame that arrived first.
 */
class FakeExtension {
  ws: WebSocket;
  inbox: any[] = [];
  private waiters: Waiter[] = [];

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on('message', (raw) => {
      let msg: any;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      this.inbox.push(msg);
      for (const w of [...this.waiters]) {
        if (w.predicate(msg)) {
          this.waiters = this.waiters.filter((x) => x !== w);
          w.resolve(msg);
        }
      }
    });
  }

  static connect(url: string): Promise<FakeExtension> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const ext = new FakeExtension(ws);
      ws.once('open', () => resolve(ext));
      ws.once('error', (err) => reject(err));
      ws.once('unexpected-response', (_req, res) => reject(new Error(`unexpected response ${res.statusCode}`)));
    });
  }

  send(msg: unknown): void {
    this.ws.send(JSON.stringify(msg));
  }

  hello(overrides: Partial<{ deviceId: string; token: string; protocol: number }> = {}): void {
    this.send({
      v: 1,
      type: 'hello',
      deviceId: overrides.deviceId ?? DEVICE_ID,
      token: overrides.token ?? TOKEN,
      capabilities: { protocol: overrides.protocol ?? 1, browser: 'Chrome/test' },
    });
  }

  /** Resolve with the first (buffered or future) message matching predicate. */
  next(predicate: (msg: any) => boolean, timeoutMs = 2000): Promise<any> {
    const buffered = this.inbox.find(predicate);
    if (buffered) return Promise.resolve(buffered);
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        predicate,
        resolve,
        reject: (err) => reject(err),
      };
      this.waiters.push(waiter);
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(new Error(`timed out waiting for message after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      /* noop */
    }
  }
}

interface Harness {
  server: http.Server;
  gateway: ChromeBridgeGateway;
  port: number;
  url: string;
  close: () => Promise<void>;
}

function startGateway(options: Partial<ConstructorParameters<typeof ChromeBridgeGateway>[0]> = {}): Promise<Harness> {
  const server = http.createServer((_req, res) => res.end('ok'));
  const gateway = new ChromeBridgeGateway({
    authenticate: async (deviceId, token) =>
      deviceId === DEVICE_ID && token === TOKEN ? { userId: USER_ID } : null,
    policy: () => ({ allowedUrlPatterns: [], blockedUrlPatterns: ['chrome://*'] }),
    limits: () => ({ maxAttachedTabs: 5 }),
    heartbeatIntervalMs: 60_000,
    commandTimeoutMs: 1_500,
    helloTimeoutMs: 1_000,
    ...options,
  });
  gateway.attach(server);

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        server,
        gateway,
        port,
        url: `ws://127.0.0.1:${port}${CHROME_BRIDGE_PATH}`,
        close: () =>
          new Promise<void>((done) => {
            gateway.detach();
            server.close(() => done());
            // Upgraded sockets the gateway never owned (e.g. a foreign path)
            // would otherwise keep server.close() waiting.
            (server as any).closeAllConnections?.();
          }),
      });
    });
  });
}

// ── tests ──────────────────────────────────────────────────────────────────

describe('ChromeBridgeGateway', () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await startGateway();
  });

  afterEach(async () => {
    await harness.close();
  });

  it('accepts a valid hello and replies with welcome + policy/limits', async () => {
    const ext = await FakeExtension.connect(harness.url);
    ext.hello();

    const welcome = await ext.next((m) => m.type === 'welcome');
    expect(welcome.protocol).toBe(1);
    expect(welcome.deviceId).toBe(DEVICE_ID);
    expect(welcome.policy.blockedUrlPatterns).toContain('chrome://*');
    expect(welcome.limits.maxAttachedTabs).toBe(5);

    expect(harness.gateway.isConnected(DEVICE_ID)).toBe(true);
    ext.close();
  });

  it('rejects a bad token with AUTH_FAILED and a 4003 close', async () => {
    const ext = await FakeExtension.connect(harness.url);
    const closed = new Promise<number>((resolve) => ext.ws.on('close', (code) => resolve(code)));
    ext.hello({ token: 'wrong-token' });

    const err = await ext.next((m) => m.type === 'error');
    expect(err.code).toBe('AUTH_FAILED');
    await expect(closed).resolves.toBe(4003);
  });

  it('rejects a protocol mismatch with PROTOCOL_MISMATCH', async () => {
    const ext = await FakeExtension.connect(harness.url);
    const closed = new Promise<number>((resolve) => ext.ws.on('close', (code) => resolve(code)));
    ext.hello({ protocol: 99 });

    const err = await ext.next((m) => m.type === 'error');
    expect(err.code).toBe('PROTOCOL_MISMATCH');
    await expect(closed).resolves.toBe(4002);
  });

  it('closes a socket that never says hello', async () => {
    const short = await startGateway({ helloTimeoutMs: 120 });
    const ext = await FakeExtension.connect(short.url);
    const closed = new Promise<number>((resolve) => ext.ws.on('close', (code) => resolve(code)));
    await expect(closed).resolves.toBe(4001);
    await short.close();
  });

  it('round-trips a command and its result', async () => {
    const ext = await FakeExtension.connect(harness.url);
    ext.hello();
    await ext.next((m) => m.type === 'welcome');

    const pending = harness.gateway.sendCommand<{ pong: boolean }>(DEVICE_ID, 'ping');
    const cmd = await ext.next((m) => m.type === 'command');
    expect(cmd.method).toBe('ping');
    expect(typeof cmd.id).toBe('number');

    ext.send({ v: 1, type: 'result', id: cmd.id, ok: true, result: { pong: true } });
    await expect(pending).resolves.toEqual({ pong: true });
    ext.close();
  });

  it('rejects with the extension error code', async () => {
    const ext = await FakeExtension.connect(harness.url);
    ext.hello();
    await ext.next((m) => m.type === 'welcome');

    const pending = harness.gateway.sendCommand(DEVICE_ID, 'cdp', { tabId: 1, method: 'Page.navigate' });
    const cmd = await ext.next((m) => m.type === 'command');
    ext.send({ v: 1, type: 'result', id: cmd.id, ok: false, error: { code: 'POLICY_BLOCKED', message: 'no' } });

    await expect(pending).rejects.toMatchObject({ code: 'POLICY_BLOCKED', message: 'no' });
    ext.close();
  });

  it('times out a command the extension never answers', async () => {
    const fast = await startGateway({ commandTimeoutMs: 80 });
    const ext = await FakeExtension.connect(fast.url);
    ext.hello();
    await ext.next((m) => m.type === 'welcome');

    await expect(fast.gateway.sendCommand(DEVICE_ID, 'ping')).rejects.toMatchObject({ code: 'TIMEOUT' });
    ext.close();
    await fast.close();
  });

  it('emits extension events', async () => {
    const ext = await FakeExtension.connect(harness.url);
    ext.hello();
    await ext.next((m) => m.type === 'welcome');

    const seen = new Promise<any>((resolve) => harness.gateway.once('event', resolve));
    ext.send({ v: 1, type: 'event', method: 'cdp.event', params: { tabId: 7, method: 'Runtime.consoleAPICalled' } });

    const event = await seen;
    expect(event.deviceId).toBe(DEVICE_ID);
    expect(event.method).toBe('cdp.event');
    expect(event.params.tabId).toBe(7);
    ext.close();
  });

  it('refuses a command to a device that is not connected', async () => {
    await expect(harness.gateway.sendCommand('no-such-device', 'ping')).rejects.toMatchObject({
      code: 'NOT_CONNECTED',
    });
  });

  it('a second connection for the same device supersedes the first', async () => {
    const ext1 = await FakeExtension.connect(harness.url);
    ext1.hello();
    await ext1.next((m) => m.type === 'welcome');

    const pending1 = harness.gateway.sendCommand(DEVICE_ID, 'ping');
    const pending1Error = pending1.then(
      () => null,
      (err) => err,
    );
    await ext1.next((m) => m.type === 'command');

    const ext2 = await FakeExtension.connect(harness.url);
    ext2.hello();
    await ext2.next((m) => m.type === 'welcome');

    expect(await pending1Error).toMatchObject({ code: 'NOT_CONNECTED' });
    expect(harness.gateway.isConnected(DEVICE_ID)).toBe(true);

    const pending2 = harness.gateway.sendCommand(DEVICE_ID, 'ping');
    const cmd2 = await ext2.next((m) => m.type === 'command');
    ext2.send({ v: 1, type: 'result', id: cmd2.id, ok: true, result: {} });
    await expect(pending2).resolves.toEqual({});

    ext1.close();
    ext2.close();
  });

  it('rejects pending commands when the socket closes', async () => {
    const ext = await FakeExtension.connect(harness.url);
    ext.hello();
    await ext.next((m) => m.type === 'welcome');

    const pending = harness.gateway.sendCommand(DEVICE_ID, 'ping');
    await ext.next((m) => m.type === 'command');
    ext.close();

    await expect(pending).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    expect(harness.gateway.isConnected(DEVICE_ID)).toBe(false);
  });

  it('disconnectDevice closes the live connection (revocation path)', async () => {
    const ext = await FakeExtension.connect(harness.url);
    ext.hello();
    await ext.next((m) => m.type === 'welcome');

    const disconnected = new Promise<any>((resolve) => harness.gateway.once('disconnected', resolve));
    expect(harness.gateway.disconnectDevice(DEVICE_ID, 4005, 'revoked')).toBe(true);

    const event = await disconnected;
    expect(event.deviceId).toBe(DEVICE_ID);
    expect(harness.gateway.isConnected(DEVICE_ID)).toBe(false);
  });

  it('answers a ping frame with pong', async () => {
    const ext = await FakeExtension.connect(harness.url);
    ext.hello();
    await ext.next((m) => m.type === 'welcome');

    ext.send({ v: 1, type: 'ping', ts: 123 });
    const pong = await ext.next((m) => m.type === 'pong');
    expect(pong.ts).toBe(123);
    ext.close();
  });

  it('terminates a device that goes silent past the heartbeat window', async () => {
    const fast = await startGateway({ heartbeatIntervalMs: 60 });
    const ext = await FakeExtension.connect(fast.url);
    ext.hello();
    await ext.next((m) => m.type === 'welcome');

    const disconnected = new Promise<any>((resolve) => fast.gateway.once('disconnected', resolve));
    const event = await disconnected;
    expect(event.reason).toContain('heartbeat');
    expect(fast.gateway.isConnected(DEVICE_ID)).toBe(false);
    await fast.close();
  });

  const FOREIGN_UPGRADE =
    'GET /some-other-ws HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\n' +
    'Upgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n';

  it('closes a foreign-path upgrade when it is the only upgrade listener', async () => {
    const socket = net.connect(harness.port, '127.0.0.1');
    await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
    socket.resume(); // otherwise the socket stays paused and never emits 'close'
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    socket.write(FOREIGN_UPGRADE);

    await closed;
    expect(harness.gateway.connectedDeviceIds()).toEqual([]);

    // the bridge path still works
    const ext = await FakeExtension.connect(harness.url);
    ext.hello();
    await expect(ext.next((m) => m.type === 'welcome')).resolves.toBeTruthy();
    ext.close();
  });

  it('leaves a foreign-path upgrade alone when another upgrade listener exists', async () => {
    const foreignSockets: any[] = [];
    harness.server.on('upgrade', (_req: any, socket: any) => foreignSockets.push(socket));

    const socket = net.connect(harness.port, '127.0.0.1');
    await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
    socket.write(FOREIGN_UPGRADE);
    await new Promise((r) => setTimeout(r, 150));

    // the gateway did not touch the socket — it belongs to whoever else handles it
    expect(harness.gateway.connectedDeviceIds()).toEqual([]);
    for (const s of foreignSockets) s.destroy();
    socket.destroy();

    const ext = await FakeExtension.connect(harness.url);
    ext.hello();
    await expect(ext.next((m) => m.type === 'welcome')).resolves.toBeTruthy();
    ext.close();
  });

  it('does not throw when detach is called twice', () => {
    expect(() => {
      harness.gateway.detach();
      harness.gateway.detach();
    }).not.toThrow();
  });

  it('ChromeBridgeError carries a code', () => {
    const err = new ChromeBridgeError('TIMEOUT', 'slow');
    expect(err.code).toBe('TIMEOUT');
    expect(err.message).toBe('slow');
  });
});
