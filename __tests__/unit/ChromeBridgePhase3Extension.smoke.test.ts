/**
 * Phase 3 extension ↔ real gateway smoke.
 *
 * Loads the real extension service worker (`extension/background.js` + `policy.js`)
 * inside a `node:vm` sandbox with a minimal `chrome` API stub, then drives the
 * whole pairing path against the **real** server pieces:
 *
 *   bridge.pair message → POST /reactor-chrome/bridge/pair (real middleware route)
 *     → token stored → WebSocket to /reactor-chrome/bridge (real ChromeBridgeGateway)
 *     → hello { deviceId, token } → welcome { policy, limits } → connected
 *     → ping command → result
 *     → debugger.attach to a blocked URL → POLICY_BLOCKED (extension-side policy)
 *     → debugger.attach to an allowed URL → ok
 *
 * The extension directory defaults to `$REACTORY_HOME/reactory-chrome-bridge-extension/extension`;
 * override with CHROME_BRIDGE_PHASE3_EXTENSION_DIR. Skipped when it is not there.
 */
import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import vm from 'vm';
import express from 'express';

jest.mock('@reactory/server-core/logging', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

// The middleware resolves the singleton service through ReactoryContextProvider.
// Unit tests have no Mongo, so hand it an in-memory stand-in service below.
const mockDevices = new Map<string, { userId: string; token: string }>();
let mockGateway: any = null;

const mockService: any = {
  attachGateway(httpServer: http.Server) {
    // Built lazily so ChromeBridgeGateway is resolved after imports.
    const { ChromeBridgeGateway } = require('../../services/chrome/ChromeBridgeGateway');
    mockGateway = new ChromeBridgeGateway({
      authenticate: async (deviceId: string, token: string) => {
        const rec = mockDevices.get(deviceId);
        return rec && rec.token === token ? { userId: rec.userId } : null;
      },
      policy: () => ({
        allowedUrlPatterns: [],
        blockedUrlPatterns: ['https://blocked.example/*', 'chrome://*'],
      }),
      limits: () => ({ maxAttachedTabs: 2 }),
      commandTimeoutMs: 5000,
      heartbeatIntervalMs: 60_000,
    });
    mockGateway.attach(httpServer);
    return mockGateway;
  },
  issuePairingCode: () => ({ code: '048219', expiresAt: new Date(Date.now() + 300000).toISOString() }),
  async pairDevice(code: string, input: any = {}) {
    if (String(code) !== '048219') {
      const { ChromeBridgeError } = require('../../services/chrome/ChromeBridgeGateway');
      throw new ChromeBridgeError('AUTH_FAILED', 'pairing code is invalid or has expired');
    }
    const deviceId = String(input.deviceId || 'device-smoke');
    const token = 'device-token-smoke';
    mockDevices.set(deviceId, { userId: 'user-smoke', token });
    return { deviceId, userId: 'user-smoke', token, label: input.label || 'Smoke Chrome' };
  },
  listDevices: async () => [],
  listSessions: () => [],
  revokeDevice: async () => true,
};

jest.mock('@reactory/server-core/context/ReactoryContextProvider', () => ({
  __esModule: true,
  default: jest.fn(async () => ({ getService: () => mockService })),
}));

import definition from '../../middleware/chrome/ChromeBridgeMiddleware';

const EXTENSION_DIR =
  process.env.CHROME_BRIDGE_PHASE3_EXTENSION_DIR ||
  path.join(process.env.REACTORY_HOME || '', 'reactory-chrome-bridge-extension', 'extension');

const canRun = !!EXTENSION_DIR && fs.existsSync(path.join(EXTENSION_DIR, 'background.js'));
const maybe = canRun ? describe : describe.skip;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (predicate: () => any, timeoutMs = 5000) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await sleep(25);
  }
  return false;
};

/**
 * Build the vm sandbox: `chrome` API stubs + Node globals the service worker uses.
 * Returns helpers to send runtime messages to the worker and to tweak the stubs.
 */
function loadExtensionWorker() {
  const store: Record<string, any> = {};
  const messageListeners: Array<(msg: any, sender: any, respond: (r: any) => void) => any> = [];
  const state = {
    tab: { id: 1, url: 'https://example.com' } as any,
    targets: [] as any[],
    attachCount: 0,
  };

  const chrome = {
    storage: {
      local: {
        async get(keys: string[]) {
          const out: Record<string, any> = {};
          for (const k of keys) if (k in store) out[k] = store[k];
          return out;
        },
        async set(obj: Record<string, any>) {
          Object.assign(store, obj);
        },
        async remove(key: string) {
          delete store[key];
        },
      },
    },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {}, setTitle() {} },
    runtime: {
      onMessage: { addListener: (fn: any) => messageListeners.push(fn) },
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
    },
    alarms: { create() {}, onAlarm: { addListener() {} } },
    debugger: {
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
      getTargets: async () => state.targets,
      attach: async () => {
        state.attachCount += 1;
      },
      detach: async () => {},
      sendCommand: async () => ({}),
    },
    tabs: {
      query: async () => [],
      get: async (tabId: number) => ({ ...state.tab, id: tabId }),
      create: async () => ({ id: 1 }),
      remove: async () => {},
      update: async () => {},
    },
  };

  // Compose the classic-script source from the two ES modules:
  // policy.js minus `export `, plus background.js minus its import line.
  const policySource = fs
    .readFileSync(path.join(EXTENSION_DIR, 'policy.js'), 'utf8')
    .replace(/^export\s+/gm, '');
  const backgroundSource = fs
    .readFileSync(path.join(EXTENSION_DIR, 'background.js'), 'utf8')
    .replace(/^import\s+\{[^}]*\}\s+from\s+['"]\.\/policy\.js['"];?\s*$/m, '');

  const sandbox: any = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    crypto: (globalThis as any).crypto,
    navigator: { userAgent: 'Chrome-Test' },
    fetch: (...args: any[]) => (globalThis as any).fetch(...args),
    WebSocket: (globalThis as any).WebSocket,
    chrome,
  };
  vm.createContext(sandbox);
  vm.runInContext(`${policySource}\n${backgroundSource}`, sandbox, { filename: 'extension-background.js' });

  const sendMessage = (msg: any): Promise<any> =>
    new Promise((resolve) => {
      const listener = messageListeners[0];
      const handled = listener(msg, {}, resolve);
      if (handled !== true) resolve(undefined);
    });

  return { store, state, sendMessage };
}

maybe('Chrome Browser Bridge — Phase 3 extension ↔ real gateway smoke', () => {
  let server: http.Server;
  let port: number;
  let worker: ReturnType<typeof loadExtensionWorker>;

  beforeEach(async () => {
    mockDevices.clear();
    mockGateway = null;

    const app = express();
    app.use(express.json());
    server = http.createServer(app);

    // Register the real middleware: attaches the real gateway on upgrade and
    // adds the real HTTP routes (pair, pairing-code, devices, sessions, info).
    await (definition.component as any)(app, server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as any).port;

    worker = loadExtensionWorker();
    await sleep(50);
  });

  afterEach(async () => {
    try {
      await worker.sendMessage({ kind: 'bridge.disconnect' });
    } catch {
      /* noop */
    }
    mockGateway?.detach?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('pairs through the real /pair route, connects to the real gateway and enforces the policy', async () => {
    // ── pairing through the real HTTP route ─────────────────────────────────
    const bad = await worker.sendMessage({
      kind: 'bridge.pair',
      serverUrl: `http://127.0.0.1:${port}`,
      code: '000000',
      label: 'Smoke Chrome',
    });
    expect(bad.ok).toBe(false);
    expect(bad.error).toMatch(/invalid or has expired/i);

    const paired = await worker.sendMessage({
      kind: 'bridge.pair',
      serverUrl: `http://127.0.0.1:${port}`,
      code: '048219',
      label: 'Smoke Chrome',
    });
    expect(paired.ok).toBe(true);
    expect(worker.store.chromeBridgeToken).toBe('device-token-smoke');

    // ── the real gateway accepted hello with the device token ──────────────
    const deviceId = String(paired.deviceId);
    const connected = await waitFor(() => mockGateway?.isConnected(deviceId));
    expect(connected).toBe(true);

    // welcome carried policy + limits; the extension persisted and enforced them
    const policyStored = await waitFor(
      () => Array.isArray(worker.store.chromeBridgePolicy?.blockedUrlPatterns),
    );
    expect(policyStored).toBe(true);
    expect(worker.store.chromeBridgePolicy.blockedUrlPatterns).toContain('https://blocked.example/*');
    expect(worker.store.chromeBridgeLimits).toEqual({ maxAttachedTabs: 2 });

    // ── a real command round-trips through the gateway ─────────────────────
    const pong = await mockGateway.sendCommand(deviceId, 'ping');
    expect(pong).toMatchObject({ pong: true, protocol: 1 });

    // ── extension-side policy is enforced on debugger.attach ───────────────
    worker.state.tab = { id: 1, url: 'https://blocked.example/x' };
    await expect(
      mockGateway.sendCommand(deviceId, 'debugger.attach', { tabId: 1 }),
    ).rejects.toMatchObject({ code: 'POLICY_BLOCKED' });
    expect(worker.state.attachCount).toBe(0);

    worker.state.tab = { id: 1, url: 'https://example.com' };
    await expect(
      mockGateway.sendCommand(deviceId, 'debugger.attach', { tabId: 1 }),
    ).resolves.toMatchObject({ attached: 1 });
    expect(worker.state.attachCount).toBe(1);

    // ── Stop refuses commands until Resume ─────────────────────────────────
    await worker.sendMessage({ kind: 'bridge.stop' });
    await expect(mockGateway.sendCommand(deviceId, 'ping')).rejects.toMatchObject({
      code: 'POLICY_BLOCKED',
    });
    await worker.sendMessage({ kind: 'bridge.resume' });
    await expect(mockGateway.sendCommand(deviceId, 'ping')).resolves.toMatchObject({ pong: true });
  }, 30_000);
});
