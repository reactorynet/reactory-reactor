import { describe, it, expect, jest } from '@jest/globals';

jest.mock('@reactory/server-core/logging', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { ChromeCdpDriver } from '../../services/chrome/ChromeCdpDriver';
import { evaluateUrlPolicy, matchesUrlPattern } from '../../services/chrome/urlPolicy';
import { ChromeBridgePolicy } from '../../services/chrome/protocol';

type SendCommand = (deviceId: string, method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<any>;

function makeDriver(opts: {
  maxAttachedTabs?: number;
  policy?: ChromeBridgePolicy;
  onCdp?: (method: string, params: any) => any;
} = {}) {
  const calls: Array<{ deviceId: string; method: string; params: any }> = [];

  const sendCommand: SendCommand = jest.fn(async (deviceId, method, params = {}) => {
    calls.push({ deviceId, method, params });

    if (method === 'debugger.attach') return { attached: (params as any).tabId };
    if (method === 'debugger.detach') return { detached: (params as any).tabId };

    if (method === 'cdp') {
      const p = params as any;
      if (opts.onCdp) return { result: opts.onCdp(p.method, p.params ?? {}) };
      if (p.method === 'Runtime.evaluate') {
        if (p.params?.expression === 'document.readyState') {
          return { result: { result: { type: 'string', value: 'complete' } } };
        }
        if (p.params?.expression === 'document.title') return { result: { result: { value: 'Page' } } };
        if (p.params?.expression === 'location.href') return { result: { result: { value: 'http://localhost/' } } };
      }
      return { result: {} };
    }
    return {};
  });

  const driver = new ChromeCdpDriver({
    sendCommand,
    maxAttachedTabs: opts.maxAttachedTabs !== undefined ? () => opts.maxAttachedTabs! : undefined,
    policy: opts.policy !== undefined ? () => opts.policy! : undefined,
  });

  return { driver, calls, sendCommand };
}

describe('ChromeCdpDriver — attach / detach', () => {
  it('attaches a tab, binding commands to the device', async () => {
    const { driver, calls } = makeDriver();
    const session = await driver.attach('dev-1', 42);

    expect(session.deviceId).toBe('dev-1');
    expect(session.tabId).toBe(42);
    expect(session.isAttached()).toBe(true);
    expect(calls[0]).toMatchObject({ deviceId: 'dev-1', method: 'debugger.attach' });
    expect(driver.attachedTabIds('dev-1')).toEqual([42]);
  });

  it('attach is idempotent for an attached tab', async () => {
    const { driver, calls } = makeDriver();
    await driver.attach('dev-1', 42);
    const before = calls.filter((c) => c.method === 'debugger.attach').length;
    await driver.attach('dev-1', 42);
    expect(calls.filter((c) => c.method === 'debugger.attach').length).toBe(before);
  });

  it('enforces the per-device attached-tab limit', async () => {
    const { driver } = makeDriver({ maxAttachedTabs: 1 });
    await driver.attach('dev-1', 1);

    await expect(driver.attach('dev-1', 2)).rejects.toMatchObject({ code: 'POLICY_BLOCKED' });
    expect(driver.attachedTabIds('dev-1')).toEqual([1]);

    // a different device has its own budget
    await expect(driver.attach('dev-2', 2)).resolves.toBeTruthy();
  });

  it('detach removes the session and asks the extension to detach', async () => {
    const { driver, calls } = makeDriver();
    await driver.attach('dev-1', 42);
    await expect(driver.detach('dev-1', 42)).resolves.toBe(true);

    expect(driver.getSession('dev-1', 42)).toBeUndefined();
    expect(calls.some((c) => c.method === 'debugger.detach' && c.params.tabId === 42)).toBe(true);
    await expect(driver.detach('dev-1', 42)).resolves.toBe(false);
  });

  it('detachLease detaches exactly the tabs the lease attached', async () => {
    const { driver } = makeDriver({ maxAttachedTabs: 5 });
    await driver.attach('dev-1', 1, { leaseId: 'lease-a' });
    await driver.attach('dev-1', 2, { leaseId: 'lease-a' });
    await driver.attach('dev-1', 3, { leaseId: 'lease-b' });

    await expect(driver.detachLease('lease-a')).resolves.toBe(2);
    expect(driver.attachedTabIds('dev-1')).toEqual([3]);
    await expect(driver.detachLease('lease-a')).resolves.toBe(0);
  });

  it('deviceDisconnected marks every session detached and clears them', async () => {
    const { driver } = makeDriver({ maxAttachedTabs: 5 });
    const s1 = await driver.attach('dev-1', 1);
    const s2 = await driver.attach('dev-1', 2);
    await driver.attach('dev-2', 9);

    driver.deviceDisconnected('dev-1');
    expect(s1.isAttached()).toBe(false);
    expect(s2.isAttached()).toBe(false);
    expect(s1.getDetachReason()).toBe('device disconnected');
    expect(driver.listSessions().map((s) => `${s.deviceId}:${s.tabId}`)).toEqual(['dev-2:9']);
  });

  it('requireSession gives a clear error for an unattached tab', () => {
    const { driver } = makeDriver();
    expect(() => driver.requireSession('dev-1', 77)).toThrow(/not attached/i);
  });
});

describe('ChromeCdpDriver — event routing', () => {
  it('feeds cdp.event to the matching session by device + tab', async () => {
    const { driver } = makeDriver();
    const session = await driver.attach('dev-1', 42);
    const other = await driver.attach('dev-1', 43);

    driver.handleGatewayEvent({
      deviceId: 'dev-1',
      method: 'cdp.event',
      params: { tabId: 42, method: 'Runtime.consoleAPICalled', params: { type: 'log', args: [{ value: 'from tab 42' }] } },
    });

    expect(session.consoleMessagesList()).toHaveLength(1);
    expect(session.consoleMessagesList()[0].text).toBe('from tab 42');
    expect(other.consoleMessagesList()).toHaveLength(0);
  });

  it('ignores cdp.event for an unknown tab or device', async () => {
    const { driver } = makeDriver();
    const session = await driver.attach('dev-1', 42);

    driver.handleGatewayEvent({
      deviceId: 'dev-1',
      method: 'cdp.event',
      params: { tabId: 999, method: 'Runtime.consoleAPICalled', params: { args: [] } },
    });
    driver.handleGatewayEvent({
      deviceId: 'dev-other',
      method: 'cdp.event',
      params: { tabId: 42, method: 'Runtime.consoleAPICalled', params: { args: [] } },
    });

    expect(session.consoleMessagesList()).toHaveLength(0);
  });

  it('routes debugger.detached to mark the session detached', async () => {
    const { driver } = makeDriver();
    const session = await driver.attach('dev-1', 42);

    driver.handleGatewayEvent({
      deviceId: 'dev-1',
      method: 'debugger.detached',
      params: { tabId: 42, reason: 'target_closed' },
    });

    expect(session.isAttached()).toBe(false);
    expect(session.getDetachReason()).toBe('target_closed');
  });
});

describe('ChromeCdpDriver — policy-guarded navigate', () => {
  const policy: ChromeBridgePolicy = {
    allowedUrlPatterns: ['http://localhost:*', 'https://*.reactory.net/*'],
    blockedUrlPatterns: ['chrome://*'],
  };

  it('refuses a URL outside policy before sending any CDP command', async () => {
    const { driver, calls } = makeDriver({ policy });
    await driver.attach('dev-1', 42);
    const before = calls.length;

    await expect(driver.navigate('dev-1', 42, 'https://evil.example.com/')).rejects.toMatchObject({
      code: 'POLICY_BLOCKED',
    });
    expect(calls.length).toBe(before);
  });

  it('navigates an allowed URL', async () => {
    const { driver, calls } = makeDriver({ policy });
    await driver.attach('dev-1', 42);
    const result = await driver.navigate('dev-1', 42, 'http://localhost:3000/home');

    expect(result.url).toBe('http://localhost/');
    expect(calls.some((c) => c.method === 'cdp' && c.params.method === 'Page.navigate')).toBe(true);
  });

  it('throws a clear error for a tab that is not attached', async () => {
    const { driver } = makeDriver({ policy });
    await expect(driver.navigate('dev-1', 404, 'http://localhost:3000/')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});

describe('urlPolicy', () => {
  it('matches glob patterns', () => {
    expect(matchesUrlPattern('http://localhost:3000/x', 'http://localhost:*')).toBe(true);
    expect(matchesUrlPattern('https://apex.reactory.net/app', 'https://*.reactory.net/*')).toBe(true);
    expect(matchesUrlPattern('https://apex.reactory.net/app', 'https://*.reactory.net')).toBe(false);
    expect(matchesUrlPattern('chrome://version', 'chrome://*')).toBe(true);
    expect(matchesUrlPattern('http://localhost:3000/x', 'https://*.reactory.net/*')).toBe(false);
  });

  it('blocks hard-coded schemes regardless of policy', () => {
    const open: ChromeBridgePolicy = { allowedUrlPatterns: [], blockedUrlPatterns: [] };
    expect(evaluateUrlPolicy('javascript:alert(1)', open)).toMatchObject({ allowed: false });
    expect(evaluateUrlPolicy('vbscript:msgbox(1)', open)).toMatchObject({ allowed: false });
    expect(evaluateUrlPolicy('https://example.com', open)).toEqual({ allowed: true });
  });

  it('blocked patterns win over the allowlist', () => {
    const result = evaluateUrlPolicy('chrome://settings', {
      allowedUrlPatterns: ['chrome://*'],
      blockedUrlPatterns: ['chrome://*'],
    });
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('blocked pattern');
  });

  it('enforces the allowlist when present', () => {
    const strict: ChromeBridgePolicy = {
      allowedUrlPatterns: ['https://*.reactory.net/*'],
      blockedUrlPatterns: [],
    };
    expect(evaluateUrlPolicy('https://apex.reactory.net/path', strict).allowed).toBe(true);
    expect(evaluateUrlPolicy('https://example.com/', strict).allowed).toBe(false);
  });

  it('empty URL is refused', () => {
    expect(evaluateUrlPolicy('', { allowedUrlPatterns: [], blockedUrlPatterns: [] }).allowed).toBe(false);
  });
});
