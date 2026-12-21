/**
 * End-to-end smoke: a real MV3 extension + real Chrome for Testing against the
 * real `ChromeBridgeGateway` and `ChromeCdpDriver`.
 *
 * Skipped unless both are configured:
 *   CHROME_BRIDGE_EXTENSION_DIR — path to the unpacked extension
 *   CHROME_FOR_TESTING          — path to the Chrome for Testing binary
 *                                 (defaults to the Playwright cache on macOS)
 *
 * This is the compatibility ratchet between the wire protocol in
 * `services/chrome/protocol.ts`, the extension that speaks it, and the CDP
 * driver's tool semantics (snapshot → click/fill through real input events).
 */
import { describe, it, expect, jest } from '@jest/globals';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { AddressInfo } from 'net';
import { spawn, ChildProcess } from 'child_process';

jest.mock('@reactory/server-core/logging', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { ChromeBridgeGateway } from '../../services/chrome/ChromeBridgeGateway';
import { ChromeCdpDriver } from '../../services/chrome/ChromeCdpDriver';
import { ChromeBridgePolicy } from '../../services/chrome/protocol';

const EXTENSION_DIR = process.env.CHROME_BRIDGE_EXTENSION_DIR || '';
const DEFAULT_CHROME_MAC = path.join(
  os.homedir(),
  'Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
);
const CHROME_BIN = process.env.CHROME_FOR_TESTING || DEFAULT_CHROME_MAC;

const canRun = !!EXTENSION_DIR && fs.existsSync(EXTENSION_DIR) && fs.existsSync(CHROME_BIN);
const maybe = canRun ? describe : describe.skip;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const FIXTURE_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Bridge Driver Fixture</title></head>
<body>
  <h1>Bridge Driver Fixture</h1>
  <input id="name" aria-label="Name" />
  <button id="btn" aria-label="Click me">Click me</button>
  <div id="out" role="status">idle</div>
  <script>
    var input = document.getElementById('name');
    var out = document.getElementById('out');
    document.getElementById('btn').addEventListener('click', function () {
      out.textContent = 'clicked';
      console.log('fixture: button clicked');
    });
    input.addEventListener('input', function () {
      out.textContent = 'name:' + input.value;
    });
  </script>
</body>
</html>`;

interface Harness {
  gateway: ChromeBridgeGateway;
  deviceId: string;
  fixtureUrl: string;
  cleanup: () => Promise<void>;
}

/**
 * Boot the fixture page server, the gateway (on the port the Phase 0 extension
 * dials by default, path `/`) and Chrome for Testing with the extension loaded
 * on the fixture page.
 */
async function startHarness(): Promise<Harness> {
  const fixtureServer = http.createServer((req, res) => {
    if (req.url === '/fixture.html' || req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(FIXTURE_HTML);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise<void>((resolve) => fixtureServer.listen(0, '127.0.0.1', () => resolve()));
  const fixturePort = (fixtureServer.address() as AddressInfo).port;
  const fixtureUrl = `http://127.0.0.1:${fixturePort}/fixture.html`;

  const server = http.createServer((_req, res) => res.end('ok'));
  // The Phase 0 extension's default relay URL has no path (ws://127.0.0.1:18777).
  const gateway = new ChromeBridgeGateway({
    path: '/',
    authenticate: async (_deviceId, token) => (token === 'spike-token' ? { userId: 'smoke-user' } : null),
    policy: () => ({ allowedUrlPatterns: [], blockedUrlPatterns: ['chrome://*'] }),
    limits: () => ({ maxAttachedTabs: 5 }),
    heartbeatIntervalMs: 60_000,
    commandTimeoutMs: 15_000,
  });
  gateway.attach(server);
  await new Promise<void>((resolve) => server.listen(18777, '127.0.0.1', () => resolve()));

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-bridge-smoke-'));
  let chrome: ChildProcess | null = null;

  const cleanup = async (): Promise<void> => {
    if (chrome && chrome.exitCode == null) {
      chrome.kill('SIGTERM');
      await sleep(500);
      if (chrome.exitCode == null) chrome.kill('SIGKILL');
    }
    gateway.detach();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => fixtureServer.close(() => resolve()));
    try {
      fs.rmSync(profileDir, { recursive: true, force: true });
    } catch {
      /* noop */
    }
  };

  try {
    const connected = new Promise<{ deviceId: string }>((resolve) =>
      gateway.once('connected', (ev: any) => resolve(ev)),
    );

    chrome = spawn(
      CHROME_BIN,
      [
        `--user-data-dir=${profileDir}`,
        `--load-extension=${EXTENSION_DIR}`,
        `--disable-extensions-except=${EXTENSION_DIR}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--headless=new',
        fixtureUrl,
      ],
      { stdio: 'ignore' },
    );

    const { deviceId } = await Promise.race([
      connected,
      sleep(45_000).then(() => {
        throw new Error('extension did not connect within 45s');
      }),
    ]);

    return { gateway, deviceId, fixtureUrl, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

maybe('Chrome Bridge — extension ↔ gateway smoke', () => {
  it('a real extension connects, says hello, and answers commands', async () => {
    const harness = await startHarness();
    try {
      const { gateway, deviceId } = harness;
      expect(deviceId).toBeTruthy();
      expect(gateway.isConnected(deviceId)).toBe(true);

      const ping = await gateway.sendCommand<{ pong: boolean; protocol: number }>(deviceId, 'ping');
      expect(ping?.pong).toBe(true);

      const tabs = await gateway.sendCommand<{ tabs: any[] }>(deviceId, 'tabs.list');
      expect(Array.isArray(tabs?.tabs)).toBe(true);
    } finally {
      await harness.cleanup();
    }
  }, 90_000);

  it('the CDP driver snapshots, clicks, fills and screenshots a real tab', async () => {
    const harness = await startHarness();
    try {
      const { gateway, deviceId, fixtureUrl } = harness;

      const tabs = await gateway.sendCommand<{ tabs: any[] }>(deviceId, 'tabs.list');
      const tab = tabs.tabs.find((t) => String(t.url || '').startsWith(fixtureUrl));
      expect(tab).toBeTruthy();

      const policy: ChromeBridgePolicy = { allowedUrlPatterns: [], blockedUrlPatterns: ['chrome://*'] };
      const driver = new ChromeCdpDriver({
        sendCommand: (device, method, params, timeoutMs) =>
          gateway.sendCommand(device, method, params, timeoutMs),
        policy: () => policy,
        maxAttachedTabs: () => 5,
      });
      // Production wires this in ReactorChromeBridgeService.attachGateway.
      gateway.on('event', (ev: any) => driver.handleGatewayEvent(ev));
      gateway.on('disconnected', ({ deviceId: gone }: any) => driver.deviceDisconnected(gone));

      const session = await driver.attach(deviceId, tab.id);
      expect(session.isAttached()).toBe(true);

      // ── snapshot: ref-addressed a11y tree ────────────────────────────────
      const snap = await session.snapshot();
      expect(snap.text).toContain('Bridge Driver Fixture');

      const button = Object.values(snap.refs).find((r) => r.role === 'button' && r.name === 'Click me');
      const textbox = Object.values(snap.refs).find((r) => r.role === 'textbox' && r.name === 'Name');
      expect(button).toBeTruthy();
      expect(textbox).toBeTruthy();

      // ── click via real Input.dispatchMouseEvent ──────────────────────────
      await session.click(button!.uid);
      await sleep(300);
      expect(await session.evaluate<string>("document.getElementById('out').textContent")).toBe('clicked');

      // console capture from the Runtime.consoleAPICalled event
      expect(session.consoleMessagesList().some((m) => m.text.includes('fixture: button clicked'))).toBe(true);

      // ── fill through the native setter + input event ─────────────────────
      const fresh = await session.snapshot();
      const textboxNow = Object.values(fresh.refs).find((r) => r.role === 'textbox' && r.name === 'Name');
      expect(textboxNow).toBeTruthy();
      const filled = await session.fill(textboxNow!.uid, 'Ada');
      expect(filled.filled).toBe(true);
      expect(await session.evaluate<string>("document.getElementById('name').value")).toBe('Ada');
      expect(await session.evaluate<string>("document.getElementById('out').textContent")).toBe('name:Ada');

      // ── screenshot ───────────────────────────────────────────────────────
      const shot = await session.screenshot();
      expect(shot.format).toBe('png');
      expect(shot.data.length).toBeGreaterThan(100);
      expect(shot.bytes).toBeGreaterThan(100);

      // ── policy guard ─────────────────────────────────────────────────────
      await expect(driver.navigate(deviceId, tab.id, 'chrome://version')).rejects.toMatchObject({
        code: 'POLICY_BLOCKED',
      });

      // ── detach ───────────────────────────────────────────────────────────
      await expect(driver.detach(deviceId, tab.id)).resolves.toBe(true);
      expect(session.isAttached()).toBe(false);
    } finally {
      await harness.cleanup();
    }
  }, 90_000);

  it('drives the chrome_* macros end-to-end against real Chrome', async () => {
    const harness = await startHarness();
    const tmpDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-macro-smoke-'));
    const prevDataRoot = process.env.REACTORY_DATA;
    process.env.REACTORY_DATA = tmpDataRoot;
    try {
      const { gateway, deviceId, fixtureUrl } = harness;
      const macros = await import('../../ai/macro/chrome/macro');

      const policy: ChromeBridgePolicy = { allowedUrlPatterns: [], blockedUrlPatterns: ['chrome://*'] };
      const driver = new ChromeCdpDriver({
        sendCommand: (device, method, params, timeoutMs) =>
          gateway.sendCommand(device, method, params, timeoutMs),
        policy: () => policy,
        maxAttachedTabs: () => 5,
      });
      gateway.on('event', (ev: any) => driver.handleGatewayEvent(ev));
      gateway.on('disconnected', ({ deviceId: gone }: any) => driver.deviceDisconnected(gone));

      // Minimal stand-in for ReactorChromeBridgeService (the real one needs Mongo).
      const leases = new Map<string, any>();
      const svc: any = {
        listDevices: async () => [
          { deviceId, label: 'Smoke Chrome', connected: gateway.isConnected(deviceId) },
        ],
        openSession: async ({ userId, deviceId: d }: any) => {
          const lease = {
            sessionId: 'sess-smoke',
            userId,
            deviceId: d,
            createdAt: new Date(),
            lastUsedAt: new Date(),
          };
          leases.set(lease.sessionId, lease);
          return lease;
        },
        getSession: (id: string) => leases.get(id),
        touchSession: () => {},
        closeSession: async (id: string) => {
          const had = leases.delete(id);
          gateway.emit('lease.closed', { sessionId: id });
          return had;
        },
        listSessions: () => [...leases.values()],
        listTabs: async (d: string) => (await gateway.sendCommand<any>(d, 'tabs.list'))?.tabs ?? [],
        sendCommand: (d: string, m: string, p?: any, t?: number) => gateway.sendCommand(d, m, p, t),
        cdp: driver,
      };

      const state: any = {
        context: {
          getService: (fqn: string) =>
            fqn === 'reactor.ReactorChromeBridgeService@1.0.0' ? svc : undefined,
        },
        user: { id: 'smoke-user' },
        vars: {},
        id: 'chat-smoke',
        personaId: 'reactor',
      };

      // 1) list devices → open session → list pages → select the fixture tab
      const devices = await macros.ChromeListDevices({}, state);
      expect(devices.success).toBe(true);
      expect(devices.data).toMatchObject({ connected: 1 });

      const opened = await macros.ChromeOpenSession({ deviceId }, state);
      expect(opened.success).toBe(true);
      expect(state.vars.chromeSessionId).toBe('sess-smoke');

      const pages = await macros.ChromeListPages({}, state);
      expect(pages.success).toBe(true);
      const tab = (pages.data as any).tabs.find((t: any) => String(t.url || '').startsWith(fixtureUrl));
      expect(tab).toBeTruthy();

      const selected = await macros.ChromeSelectPage({ tabId: String(tab.id) }, state);
      expect(selected.success).toBe(true);
      expect(state.vars.chromeTabId).toBe(tab.id);

      // 2) snapshot → find the button uid → click → evaluate the result
      const snap = await macros.ChromeSnapshot({}, state);
      expect(snap.success).toBe(true);
      const buttonMatch = /\[(e\d+)\] button "Click me"/.exec((snap.data as any).text);
      expect(buttonMatch).toBeTruthy();

      const click = await macros.ChromeClick({ uid: buttonMatch![1] }, state);
      expect(click.success).toBe(true);
      const out = await macros.ChromeEvaluate(
        { expression: "document.getElementById('out').textContent" },
        state,
      );
      expect(out.data).toEqual({ value: 'clicked' });

      // 3) fill → the input handler updates the output div
      const snap2 = await macros.ChromeSnapshot({}, state);
      const textboxMatch = /\[(e\d+)\] textbox "Name"/.exec((snap2.data as any).text);
      expect(textboxMatch).toBeTruthy();
      const fill = await macros.ChromeFill({ uid: textboxMatch![1], value: 'Grace' }, state);
      expect(fill.success).toBe(true);
      const out2 = await macros.ChromeEvaluate(
        { expression: "document.getElementById('out').textContent" },
        state,
      );
      expect(out2.data).toEqual({ value: 'name:Grace' });

      // 4) console messages, screenshot, policy block, close
      const consoleList = await macros.ChromeListConsoleMessages({}, state);
      expect(consoleList.success).toBe(true);
      expect(JSON.stringify(consoleList.data)).toContain('fixture: button clicked');

      const shot = await macros.ChromeScreenshot({ format: 'png' }, state);
      expect(shot.success).toBe(true);
      expect((shot.data as any).path).toContain(tmpDataRoot);

      const blocked = await macros.ChromeNavigate({ url: 'chrome://version' }, state);
      expect(blocked.success).toBe(false);
      expect(blocked.error).toContain('blocked by policy');

      const closed = await macros.ChromeCloseSession({}, state);
      expect(closed.success).toBe(true);
      expect(state.vars.chromeSessionId).toBeUndefined();
    } finally {
      if (prevDataRoot === undefined) delete process.env.REACTORY_DATA;
      else process.env.REACTORY_DATA = prevDataRoot;
      try {
        fs.rmSync(tmpDataRoot, { recursive: true, force: true });
      } catch {
        /* noop */
      }
      await harness.cleanup();
    }
  }, 90_000);
});
