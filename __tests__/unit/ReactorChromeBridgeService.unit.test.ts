import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import { createHash } from 'crypto';

jest.mock('@reactory/server-core/logging', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('@reactory/server-core/application/decorators/service', () => ({
  service: () => (cls: unknown) => cls,
}));

jest.mock('../../models/ChromeBridgeDevice', () => ({
  __esModule: true,
  default: {
    findOne: jest.fn(),
    findOneAndUpdate: jest.fn(),
    updateOne: jest.fn(),
    find: jest.fn(),
  },
}));

import ChromeBridgeDeviceModel from '../../models/ChromeBridgeDevice';
import ReactorChromeBridgeService from '../../services/chrome/ReactorChromeBridgeService';
import { PairingCodeStore } from '../../services/chrome/PairingCodeStore';

// ── in-memory stand-in for the mongoose model ──────────────────────────────

type Doc = Record<string, any>;
let devices: Doc[] = [];

const matches = (doc: Doc, query: Doc): boolean =>
  Object.entries(query).every(([key, value]) => (value === null ? doc[key] == null : doc[key] === value));

function installModel(): void {
  devices = [];

  (ChromeBridgeDeviceModel.findOne as jest.Mock).mockImplementation((query: Doc) => ({
    lean: async () => devices.find((d) => matches(d, query)) ?? null,
  }));

  (ChromeBridgeDeviceModel.find as jest.Mock).mockImplementation((query: Doc) => ({
    sort: () => ({ lean: async () => devices.filter((d) => matches(d, query)) }),
  }));

  (ChromeBridgeDeviceModel.findOneAndUpdate as jest.Mock).mockImplementation(
    async (query: Doc, update: { $set: Doc }) => {
      let doc = devices.find((d) => d.deviceId === query.deviceId);
      if (!doc) {
        doc = { deviceId: query.deviceId, createdAt: new Date() };
        devices.push(doc);
      }
      Object.assign(doc, update.$set);
      return doc;
    },
  );

  (ChromeBridgeDeviceModel.updateOne as jest.Mock).mockImplementation(
    async (query: Doc, update: { $set: Doc }) => {
      const doc = devices.find((d) => matches(d, query));
      if (!doc) return { modifiedCount: 0 };
      Object.assign(doc, update.$set);
      return { modifiedCount: 1 };
    },
  );
}

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

let service: ReactorChromeBridgeService;

beforeEach(() => {
  installModel();
  service = new ReactorChromeBridgeService();
  service.pairingStore = new PairingCodeStore();
  service.now = () => 1_800_000_000_000; // pinned clock for rate-limit tests
});

// ── PairingCodeStore ───────────────────────────────────────────────────────

describe('PairingCodeStore', () => {
  it('issues a 6-digit code and consumes it exactly once', () => {
    const store = new PairingCodeStore();
    const issued = store.issue('user-1');
    expect(issued.code).toMatch(/^\d{6}$/);

    expect(store.consume(issued.code)).toBe('user-1');
    expect(store.consume(issued.code)).toBeNull();
  });

  it('rejects an unknown code', () => {
    const store = new PairingCodeStore();
    expect(store.consume('000000')).toBeNull();
  });

  it('expires a code after its TTL', async () => {
    const store = new PairingCodeStore(10);
    const issued = store.issue('user-1');
    await new Promise((r) => setTimeout(r, 25));
    expect(store.consume(issued.code)).toBeNull();
  });
});

// ── pairing / device registry ──────────────────────────────────────────────

describe('ReactorChromeBridgeService — pairing', () => {
  it('pairs a device: swaps the code for a token and stores only its hash', async () => {
    const { code } = service.issuePairingCode('user-1');
    const paired = await service.pairDevice(code, { label: 'Dev Chrome', browser: 'Chrome/159', profile: 'Agent' });

    expect(paired.userId).toBe('user-1');
    expect(paired.label).toBe('Dev Chrome');
    expect(paired.token).toMatch(/^[0-9a-f]{64}$/);

    const stored = devices.find((d) => d.deviceId === paired.deviceId);
    expect(stored?.tokenHash).toBe(sha256(paired.token));
    expect(stored?.tokenHash).not.toBe(paired.token);
    expect(stored?.label).toBe('Dev Chrome');
  });

  it('rejects a bad pairing code with AUTH_FAILED', async () => {
    await expect(service.pairDevice('999999')).rejects.toMatchObject({ code: 'AUTH_FAILED' });
  });

  it('rate-limits pairing attempts per key', async () => {
    for (let i = 0; i < 10; i++) {
      await expect(service.pairDevice('000000', {}, { attemptKey: '1.2.3.4' })).rejects.toMatchObject({
        code: 'AUTH_FAILED',
      });
    }
    await expect(service.pairDevice('000000', {}, { attemptKey: '1.2.3.4' })).rejects.toMatchObject({
      code: 'RATE_LIMITED',
    });
    // a different key is unaffected
    await expect(service.pairDevice('000000', {}, { attemptKey: '5.6.7.8' })).rejects.toMatchObject({
      code: 'AUTH_FAILED',
    });
  });

  it('does not let a device id registered to another user be reclaimed', async () => {
    devices.push({
      deviceId: 'claimed-device',
      userId: 'other-user',
      label: 'Other',
      tokenHash: sha256('x'),
      createdAt: new Date(),
    });

    const { code } = service.issuePairingCode('user-1');
    const paired = await service.pairDevice(code, { deviceId: 'claimed-device' });

    expect(paired.deviceId).not.toBe('claimed-device');
    expect(devices.find((d) => d.deviceId === 'claimed-device')?.userId).toBe('other-user');
  });
});

describe('ReactorChromeBridgeService — authentication', () => {
  it('authenticates a paired device token', async () => {
    const { code } = service.issuePairingCode('user-1');
    const paired = await service.pairDevice(code);

    await expect(service.authenticateDevice(paired.deviceId, paired.token)).resolves.toEqual({ userId: 'user-1' });
    await expect(service.authenticateDevice(paired.deviceId, 'wrong-token')).resolves.toBeNull();
    await expect(service.authenticateDevice('unknown-device', paired.token)).resolves.toBeNull();
  });

  it('rejects a revoked device', async () => {
    const { code } = service.issuePairingCode('user-1');
    const paired = await service.pairDevice(code);

    await expect(service.revokeDevice('user-1', paired.deviceId)).resolves.toBe(true);
    await expect(service.authenticateDevice(paired.deviceId, paired.token)).resolves.toBeNull();
  });

  it('lists devices for a user with a connected flag', async () => {
    const { code } = service.issuePairingCode('user-1');
    const paired = await service.pairDevice(code, { label: 'Dev' });

    service.gateway = { isConnected: (id: string) => id === paired.deviceId } as any;

    const list = await service.listDevices('user-1');
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ deviceId: paired.deviceId, label: 'Dev', connected: true });

    await expect(service.listDevices('another-user')).resolves.toEqual([]);
  });

  it('revoking closes a live connection', async () => {
    const { code } = service.issuePairingCode('user-1');
    const paired = await service.pairDevice(code);

    const disconnectDevice = jest.fn(() => true);
    service.gateway = { isConnected: () => true, disconnectDevice } as any;

    await service.revokeDevice('user-1', paired.deviceId);
    expect(disconnectDevice).toHaveBeenCalledWith(paired.deviceId, 4005, 'device revoked');
  });
});

// ── leases ─────────────────────────────────────────────────────────────────

describe('ReactorChromeBridgeService — leases', () => {
  const setupDevice = async () => {
    const { code } = service.issuePairingCode('user-1');
    return service.pairDevice(code);
  };

  it('opens and closes a lease for a paired device', async () => {
    const device = await setupDevice();
    const lease = await service.openSession({ userId: 'user-1', deviceId: device.deviceId, chatSessionId: 'chat-1' });

    expect(lease.sessionId).toBeTruthy();
    expect(service.getSession(lease.sessionId)?.deviceId).toBe(device.deviceId);
    expect(service.listSessions('user-1')).toHaveLength(1);

    await expect(service.closeSession(lease.sessionId, 'user-1')).resolves.toBe(true);
    expect(service.getSession(lease.sessionId)).toBeUndefined();
    expect(service.listSessions('user-1')).toHaveLength(0);
  });

  it('refuses a lease on a device that is not the user’s', async () => {
    const device = await setupDevice();
    await expect(service.openSession({ userId: 'someone-else', deviceId: device.deviceId })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('refuses a second lease while one is open (default limit 1)', async () => {
    const device = await setupDevice();
    await service.openSession({ userId: 'user-1', deviceId: device.deviceId });

    await expect(service.openSession({ userId: 'user-1', deviceId: device.deviceId })).rejects.toMatchObject({
      code: 'POLICY_BLOCKED',
    });
  });

  it('does not let another user close a lease', async () => {
    const device = await setupDevice();
    const lease = await service.openSession({ userId: 'user-1', deviceId: device.deviceId });
    await expect(service.closeSession(lease.sessionId, 'user-2')).resolves.toBe(false);
  });

  it('emits lease.closed when the idle sweep closes a lease', async () => {
    const device = await setupDevice();
    const lease = await service.openSession({ userId: 'user-1', deviceId: device.deviceId });

    const emit = jest.fn();
    service.gateway = { emit, isConnected: () => true } as any;

    // age the lease past the 15 minute idle timeout
    const stored = (service as any).leases.get(lease.sessionId);
    stored.lastUsedAt = new Date(service.now() - 16 * 60 * 1000);

    (service as any).sweepIdleLeases();

    expect(service.getSession(lease.sessionId)).toBeUndefined();
    expect(emit).toHaveBeenCalledWith('lease.closed', expect.objectContaining({ sessionId: lease.sessionId }));
  });

  it('touchSession keeps a lease alive', async () => {
    const device = await setupDevice();
    const lease = await service.openSession({ userId: 'user-1', deviceId: device.deviceId });

    const before = (service as any).leases.get(lease.sessionId).lastUsedAt.getTime();
    service.now = () => 1_800_000_000_000 + 5 * 60 * 1000;
    service.touchSession(lease.sessionId);
    const after = (service as any).leases.get(lease.sessionId).lastUsedAt.getTime();

    expect(after).toBeGreaterThan(before);
  });
});

// ── policy ─────────────────────────────────────────────────────────────────

describe('ReactorChromeBridgeService — policy', () => {
  it('defaults to a blocked-scheme list and reads env overrides', () => {
    const prevAllowed = process.env.REACTORY_CHROME_ALLOWED_URL_PATTERNS;
    const prevBlocked = process.env.REACTORY_CHROME_BLOCKED_URL_PATTERNS;

    delete process.env.REACTORY_CHROME_ALLOWED_URL_PATTERNS;
    delete process.env.REACTORY_CHROME_BLOCKED_URL_PATTERNS;

    const defaults = service.getPolicy();
    expect(defaults.allowedUrlPatterns).toEqual([]);
    expect(defaults.blockedUrlPatterns).toContain('chrome://*');
    expect(defaults.blockedUrlPatterns).toContain('file:*');

    process.env.REACTORY_CHROME_ALLOWED_URL_PATTERNS = 'https://*.reactory.net/*, http://localhost:*';
    process.env.REACTORY_CHROME_BLOCKED_URL_PATTERNS = 'chrome://*, https://prod.example.com/*';
    const overridden = service.getPolicy();
    expect(overridden.allowedUrlPatterns).toEqual(['https://*.reactory.net/*', 'http://localhost:*']);
    expect(overridden.blockedUrlPatterns).toEqual(['chrome://*', 'https://prod.example.com/*']);

    if (prevAllowed === undefined) delete process.env.REACTORY_CHROME_ALLOWED_URL_PATTERNS;
    else process.env.REACTORY_CHROME_ALLOWED_URL_PATTERNS = prevAllowed;
    if (prevBlocked === undefined) delete process.env.REACTORY_CHROME_BLOCKED_URL_PATTERNS;
    else process.env.REACTORY_CHROME_BLOCKED_URL_PATTERNS = prevBlocked;
  });

  it('reports limits from env with a sane default', () => {
    const prev = process.env.REACTORY_CHROME_MAX_ATTACHED_TABS;
    delete process.env.REACTORY_CHROME_MAX_ATTACHED_TABS;
    expect(service.getLimits().maxAttachedTabs).toBe(5);

    process.env.REACTORY_CHROME_MAX_ATTACHED_TABS = '3';
    expect(service.getLimits().maxAttachedTabs).toBe(3);

    if (prev === undefined) delete process.env.REACTORY_CHROME_MAX_ATTACHED_TABS;
    else process.env.REACTORY_CHROME_MAX_ATTACHED_TABS = prev;
  });
});

// ── audit ─────────────────────────────────────────────────────────────────

const flushAudit = () => new Promise<void>((resolve) => setImmediate(resolve));

const installAudit = () => {
  const logAuditEvent = jest.fn(async () => ({}));
  service.context = {
    getService: (id: string) =>
      id === 'core.ReactoryAuditService@1.0.0' ? { logAuditEvent } : undefined,
  } as any;
  return logAuditEvent;
};

describe('ReactorChromeBridgeService — audit', () => {
  it('writes an audit entry when a device is paired', async () => {
    const logAuditEvent = installAudit();
    const { code } = service.issuePairingCode('user-1');
    const paired = await service.pairDevice(code, { label: 'Dev Chrome' });
    await flushAudit();

    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'chrome-bridge.device.pair',
        source: 'reactor-chrome-bridge',
        user: 'user-1',
        actorType: 'user',
        actorId: 'user-1',
        resourceType: 'chrome-bridge',
        resourceId: paired.deviceId,
        success: true,
        metadata: expect.objectContaining({ deviceId: paired.deviceId, label: 'Dev Chrome' }),
        moduleName: 'reactory-reactor',
      }),
    );
  });

  it('audits a device connect, revoke, session open and session close', async () => {
    const logAuditEvent = installAudit();
    const { code } = service.issuePairingCode('user-1');
    const paired = await service.pairDevice(code);

    await service.authenticateDevice(paired.deviceId, paired.token);

    const lease = await service.openSession({ userId: 'user-1', deviceId: paired.deviceId, chatSessionId: 'chat-1' });
    await service.closeSession(lease.sessionId, 'user-1');
    await service.revokeDevice('user-1', paired.deviceId);
    await flushAudit();

    const actions = logAuditEvent.mock.calls.map((c: any[]) => c[0].action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'chrome-bridge.device.connect',
        'chrome-bridge.session.open',
        'chrome-bridge.session.close',
        'chrome-bridge.device.revoke',
      ]),
    );

    const open = logAuditEvent.mock.calls.map((c: any[]) => c[0]).find((e: any) => e.action === 'chrome-bridge.session.open');
    expect(open).toEqual(
      expect.objectContaining({
        user: 'user-1',
        resourceId: paired.deviceId,
        metadata: expect.objectContaining({ sessionId: lease.sessionId, chatSessionId: 'chat-1' }),
      }),
    );
  });

  it('audits the lease expiry of the idle sweep', async () => {
    const logAuditEvent = installAudit();
    const { code } = service.issuePairingCode('user-1');
    const paired = await service.pairDevice(code);
    const lease = await service.openSession({ userId: 'user-1', deviceId: paired.deviceId });

    const stored = (service as any).leases.get(lease.sessionId);
    stored.lastUsedAt = new Date(service.now() - 16 * 60 * 1000);
    (service as any).sweepIdleLeases();
    await flushAudit();

    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'chrome-bridge.session.expire',
        user: 'user-1',
        metadata: expect.objectContaining({ sessionId: lease.sessionId }),
      }),
    );
  });

  it('does not fail the bridge call when the audit service throws', async () => {
    service.context = {
      getService: () => ({
        logAuditEvent: async () => {
          throw new Error('audit store down');
        },
      }),
    } as any;

    const { code } = service.issuePairingCode('user-1');
    await expect(service.pairDevice(code)).resolves.toMatchObject({ userId: 'user-1' });
    await flushAudit();
  });

  it('is a no-op when the audit service is not registered', async () => {
    service.context = { getService: () => undefined } as any;
    const { code } = service.issuePairingCode('user-1');
    await expect(service.pairDevice(code)).resolves.toMatchObject({ userId: 'user-1' });
  });
});

// ── command rate limit ────────────────────────────────────────────────────

describe('ReactorChromeBridgeService — command rate limit', () => {
  const installGateway = (impl: () => Promise<any> = async () => ({ ok: true })) => {
    const sendCommand = jest.fn(impl);
    service.gateway = { sendCommand } as any;
    return sendCommand;
  };

  it('sends a command through the gateway and audits it', async () => {
    const logAuditEvent = installAudit();
    const sendCommand = installGateway();

    await expect(service.sendCommand('dev-1', 'tabs.list')).resolves.toEqual({ ok: true });
    expect(sendCommand).toHaveBeenCalledWith('dev-1', 'tabs.list', {}, undefined);

    await flushAudit();
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'chrome-bridge.command',
        resourceId: 'dev-1',
        success: true,
        metadata: expect.objectContaining({ method: 'tabs.list' }),
      }),
    );
  });

  it('audits a failed command with the error message', async () => {
    const logAuditEvent = installAudit();
    const sendCommand = installGateway();
    sendCommand.mockRejectedValue(new Error('extension said no'));

    await expect(service.sendCommand('dev-1', 'cdp')).rejects.toThrow('extension said no');
    await flushAudit();
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'chrome-bridge.command',
        success: false,
        errorMessage: 'extension said no',
      }),
    );
  });

  it('refuses commands past the per-device per-minute limit (RATE_LIMITED)', async () => {
    const prev = process.env.REACTORY_CHROME_MAX_COMMANDS_PER_MINUTE;
    process.env.REACTORY_CHROME_MAX_COMMANDS_PER_MINUTE = '2';
    try {
      installGateway();
      await service.sendCommand('dev-1', 'ping');
      await service.sendCommand('dev-1', 'ping');
      await expect(service.sendCommand('dev-1', 'ping')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
      // another device has its own window
      await expect(service.sendCommand('dev-2', 'ping')).resolves.toBeTruthy();
    } finally {
      if (prev === undefined) delete process.env.REACTORY_CHROME_MAX_COMMANDS_PER_MINUTE;
      else process.env.REACTORY_CHROME_MAX_COMMANDS_PER_MINUTE = prev;
    }
  });

  it('lets the device command again after a minute', async () => {
    const prev = process.env.REACTORY_CHROME_MAX_COMMANDS_PER_MINUTE;
    process.env.REACTORY_CHROME_MAX_COMMANDS_PER_MINUTE = '1';
    let clock = 1_800_000_000_000;
    service.now = () => clock;
    try {
      installGateway();
      await service.sendCommand('dev-1', 'ping');
      await expect(service.sendCommand('dev-1', 'ping')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
      clock += 60_001;
      await expect(service.sendCommand('dev-1', 'ping')).resolves.toBeTruthy();
    } finally {
      if (prev === undefined) delete process.env.REACTORY_CHROME_MAX_COMMANDS_PER_MINUTE;
      else process.env.REACTORY_CHROME_MAX_COMMANDS_PER_MINUTE = prev;
    }
  });

  it('reports NOT_CONNECTED when the gateway is not attached', async () => {
    service.gateway = null;
    await expect(service.sendCommand('dev-1', 'ping')).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
  });
});
