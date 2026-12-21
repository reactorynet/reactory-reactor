jest.mock('passport', () => ({
  __esModule: true,
  default: { authenticate: () => 'jwt' },
}));

jest.mock('@reactory/server-core/context/ReactoryContextProvider', () => {
  const service = {
    attachGateway: jest.fn(),
    issuePairingCode: jest.fn(() => ({ code: '123456', expiresAt: '2026-01-01T00:00:00.000Z' })),
    pairDevice: jest.fn(),
    listDevices: jest.fn(),
    revokeDevice: jest.fn(),
    listSessions: jest.fn(),
  };
  return {
    __esModule: true,
    default: jest.fn(async () => ({ getService: () => service })),
    __service: service,
  };
});

import definition, { chromeBridgeInfo, requireChromeBridgeRole, trimTrailingSlashes } from './ChromeBridgeMiddleware';
import reactorContextProvider from '@reactory/server-core/context/ReactoryContextProvider';
import * as providerModule from '@reactory/server-core/context/ReactoryContextProvider';
import { ChromeBridgeError } from '../../services/chrome/ChromeBridgeGateway';

const mockService = (providerModule as any).__service;
const attachGateway = mockService.attachGateway;
const issuePairingCode = mockService.issuePairingCode;
const pairDevice = mockService.pairDevice;
const listDevices = mockService.listDevices;
const revokeDevice = mockService.revokeDevice;
const listSessions = mockService.listSessions;

function makeApp() {
  const routes: Record<string, any> = {};
  const app: any = {
    post: (path: string, ...handlers: any[]) => (routes[`POST ${path}`] = handlers),
    get: (path: string, ...handlers: any[]) => (routes[`GET ${path}`] = handlers),
    delete: (path: string, ...handlers: any[]) => (routes[`DELETE ${path}`] = handlers),
  };
  return { app, routes };
}

const mockRes = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body: any) => {
    res.body = body;
    return res;
  };
  return res;
};

describe('ChromeBridgeMiddleware', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('is an async configuration middleware', () => {
    expect(definition.type).toBe('configuration');
    expect(definition.async).toBe(true);
  });

  it('attaches the gateway to the http server and registers the routes', async () => {
    const { app, routes } = makeApp();
    const server: any = { on: jest.fn(), removeListener: jest.fn() };

    const started = (definition.component as any)(app, server);
    expect(typeof started?.then).toBe('function');
    await started;

    expect(reactorContextProvider).toHaveBeenCalled();
    expect(attachGateway).toHaveBeenCalledWith(server);

    expect(routes).toHaveProperty('POST /reactor-chrome/bridge/pairing-code');
    expect(routes).toHaveProperty('POST /reactor-chrome/bridge/pair');
    expect(routes).toHaveProperty('GET /reactor-chrome/bridge/devices');
    expect(routes).toHaveProperty('DELETE /reactor-chrome/bridge/devices/:deviceId');
    expect(routes).toHaveProperty('GET /reactor-chrome/bridge/sessions');
  });

  it('an authenticated user can mint a pairing code', async () => {
    const { app, routes } = makeApp();
    await (definition.component as any)(app, { on: jest.fn(), removeListener: jest.fn() } as any);

    const handler = routes['POST /reactor-chrome/bridge/pairing-code'].at(-1);
    const res = mockRes();
    await handler({ context: { user: { _id: 'user-1' } } }, res);

    expect(issuePairingCode).toHaveBeenCalledWith('user-1');
    expect(res.statusCode).toBe(200);
    expect(res.body.code).toBe('123456');
  });

  it('a request without a user gets 401 on the pairing-code route', async () => {
    const { app, routes } = makeApp();
    await (definition.component as any)(app, { on: jest.fn(), removeListener: jest.fn() } as any);

    const handler = routes['POST /reactor-chrome/bridge/pairing-code'].at(-1);
    const res = mockRes();
    await handler({ context: {} }, res);

    expect(res.statusCode).toBe(401);
    expect(issuePairingCode).not.toHaveBeenCalled();
  });

  it('the pair route passes the code and the attempt key', async () => {
    pairDevice.mockResolvedValue({ deviceId: 'dev-1', token: 'tok', label: 'Chrome' });
    const { app, routes } = makeApp();
    await (definition.component as any)(app, { on: jest.fn(), removeListener: jest.fn() } as any);

    const handler = routes['POST /reactor-chrome/bridge/pair'].at(-1);
    const res = mockRes();
    await handler({ body: { code: '123456', deviceId: 'dev-1', label: 'Dev' }, ip: '10.0.0.1' }, res);

    expect(pairDevice).toHaveBeenCalledWith(
      '123456',
      expect.objectContaining({ deviceId: 'dev-1', label: 'Dev' }),
      { attemptKey: '10.0.0.1' },
    );
    expect(res.body).toEqual({ deviceId: 'dev-1', token: 'tok', label: 'Chrome' });
  });

  it('maps a POLICY_BLOCKED service error to 409 and AUTH_FAILED to 401', async () => {
    const { app, routes } = makeApp();
    await (definition.component as any)(app, { on: jest.fn(), removeListener: jest.fn() } as any);
    const handler = routes['POST /reactor-chrome/bridge/pair'].at(-1);

    pairDevice.mockRejectedValue(new ChromeBridgeError('POLICY_BLOCKED', 'busy'));
    const res1 = mockRes();
    await handler({ body: { code: '1' }, ip: '1' }, res1);
    expect(res1.statusCode).toBe(409);

    pairDevice.mockRejectedValue(new ChromeBridgeError('AUTH_FAILED', 'bad code'));
    const res2 = mockRes();
    await handler({ body: { code: '1' }, ip: '1' }, res2);
    expect(res2.statusCode).toBe(401);
  });

  it('the devices route lists devices for the signed-in user', async () => {
    listDevices.mockResolvedValue([{ deviceId: 'dev-1', label: 'Dev', connected: true }]);
    const { app, routes } = makeApp();
    await (definition.component as any)(app, { on: jest.fn(), removeListener: jest.fn() } as any);

    const handler = routes['GET /reactor-chrome/bridge/devices'].at(-1);
    const res = mockRes();
    await handler({ context: { user: { _id: 'user-1' } } }, res);

    expect(listDevices).toHaveBeenCalledWith('user-1');
    expect(res.body.devices).toHaveLength(1);
  });

  it('the delete route revokes a device, and 404s when not found', async () => {
    const { app, routes } = makeApp();
    await (definition.component as any)(app, { on: jest.fn(), removeListener: jest.fn() } as any);
    const handler = routes['DELETE /reactor-chrome/bridge/devices/:deviceId'].at(-1);

    revokeDevice.mockResolvedValue(true);
    const res = mockRes();
    await handler({ context: { user: { _id: 'user-1' } }, params: { deviceId: 'dev-1' } }, res);
    expect(revokeDevice).toHaveBeenCalledWith('user-1', 'dev-1');
    expect(res.body).toEqual({ revoked: true });

    revokeDevice.mockResolvedValue(false);
    const res2 = mockRes();
    await handler({ context: { user: { _id: 'user-1' } }, params: { deviceId: 'nope' } }, res2);
    expect(res2.statusCode).toBe(404);
  });

  // ── bridge info (P3-5) ─────────────────────────────────────────────────────

  it('the info route returns the server-supplied extension link and API root', async () => {
    const prevUrl = process.env.REACTORY_CHROME_EXTENSION_URL;
    const prevRoot = process.env.API_URI_ROOT;
    process.env.REACTORY_CHROME_EXTENSION_URL = 'https://chromewebstore.google.com/detail/reactory-bridge/abc';
    process.env.API_URI_ROOT = 'https://apex.reactory.net';
    try {
      const { app, routes } = makeApp();
      await (definition.component as any)(app, { on: jest.fn(), removeListener: jest.fn() } as any);

      expect(routes).toHaveProperty('GET /reactor-chrome/bridge/info');
      const handler = routes['GET /reactor-chrome/bridge/info'].at(-1);
      const res = mockRes();
      await handler({ context: { user: { _id: 'user-1' } }, protocol: 'https', get: () => 'ignored' }, res);

      expect(res.statusCode).toBe(200);
      expect(res.body).toEqual({
        extensionUrl: 'https://chromewebstore.google.com/detail/reactory-bridge/abc',
        serverUrl: 'https://apex.reactory.net',
      });
    } finally {
      if (prevUrl === undefined) delete process.env.REACTORY_CHROME_EXTENSION_URL;
      else process.env.REACTORY_CHROME_EXTENSION_URL = prevUrl;
      if (prevRoot === undefined) delete process.env.API_URI_ROOT;
      else process.env.API_URI_ROOT = prevRoot;
    }
  });

  it('the info route is 401 without a signed-in user', async () => {
    const { app, routes } = makeApp();
    await (definition.component as any)(app, { on: jest.fn(), removeListener: jest.fn() } as any);
    const handler = routes['GET /reactor-chrome/bridge/info'].at(-1);
    const res = mockRes();
    await handler({ context: {} }, res);
    expect(res.statusCode).toBe(401);
  });

  it('chromeBridgeInfo hides the link when REACTORY_CHROME_EXTENSION_URL is unset and derives the root from the request', () => {
    const prevUrl = process.env.REACTORY_CHROME_EXTENSION_URL;
    const prevRoot = process.env.API_URI_ROOT;
    delete process.env.REACTORY_CHROME_EXTENSION_URL;
    delete process.env.API_URI_ROOT;
    try {
      const req = { protocol: 'http', get: () => 'localhost:4000' };
      expect(chromeBridgeInfo(req)).toEqual({ extensionUrl: '', serverUrl: 'http://localhost:4000' });
      // trailing slash trimmed
      process.env.API_URI_ROOT = 'https://apex.reactory.net/';
      expect(chromeBridgeInfo(req).serverUrl).toBe('https://apex.reactory.net');
    } finally {
      if (prevUrl === undefined) delete process.env.REACTORY_CHROME_EXTENSION_URL;
      else process.env.REACTORY_CHROME_EXTENSION_URL = prevUrl;
      if (prevRoot === undefined) delete process.env.API_URI_ROOT;
      else process.env.API_URI_ROOT = prevRoot;
    }
  });

  // js/polynomial-redos (code-scanning alert 376): the Host header is client
  // controlled and the old `replace(/\/+$/, '')` backtracked quadratically on a
  // long run of slashes that is not at the end. trimTrailingSlashes walks back
  // over the run instead — linear.
  it('trimTrailingSlashes is linear on a hostile Host header (no regex backtracking)', () => {
    const prevRoot = process.env.API_URI_ROOT;
    delete process.env.API_URI_ROOT;
    try {
      const hostileHost = `${'a'.repeat(16)}${'/'.repeat(200_000)}x`;
      const req = { protocol: 'http', get: () => hostileHost };
      const started = Date.now();
      const result = chromeBridgeInfo(req).serverUrl;
      const elapsed = Date.now() - started;

      expect(result).toBe(`http://${hostileHost}`);
      // Would be seconds (or minutes) with the quadratic regex; the loop is sub-ms.
      expect(elapsed).toBeLessThan(500);

      expect(trimTrailingSlashes('https://apex.reactory.net///')).toBe('https://apex.reactory.net');
      expect(trimTrailingSlashes('/////')).toBe('');
      expect(trimTrailingSlashes('')).toBe('');
    } finally {
      if (prevRoot === undefined) delete process.env.API_URI_ROOT;
      else process.env.API_URI_ROOT = prevRoot;
    }
  });
});

// ── role gate (item 8) ───────────────────────────────────────────────────

describe('ChromeBridgeMiddleware — role gate', () => {
  const roleContext = (roles: string[]) => ({ hasRole: (role: string) => roles.includes(role) });

  it('lets a user with a bridge role through (next called)', () => {
    const next = jest.fn();
    const res = mockRes();
    requireChromeBridgeRole({ context: roleContext(['CHROME_USER']) }, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(200);
  });

  it('refuses a signed-in user with no bridge role (403 FORBIDDEN)', () => {
    const next = jest.fn();
    const res = mockRes();
    requireChromeBridgeRole({ context: roleContext(['USER']) }, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    expect(res.body.code).toBe('FORBIDDEN');
  });

  it('refuses safely when the context has no hasRole (anonymous shape)', () => {
    const next = jest.fn();
    const res = mockRes();
    requireChromeBridgeRole({ context: {} }, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
  });

  it('the five signed-in routes include the role gate after authentication', async () => {
    const { app, routes } = makeApp();
    await (definition.component as any)(app, { on: jest.fn(), removeListener: jest.fn() } as any);

    const gated = [
      'POST /reactor-chrome/bridge/pairing-code',
      'GET /reactor-chrome/bridge/devices',
      'DELETE /reactor-chrome/bridge/devices/:deviceId',
      'GET /reactor-chrome/bridge/info',
      'GET /reactor-chrome/bridge/sessions',
    ];
    for (const route of gated) {
      expect(routes[route]).toContain(requireChromeBridgeRole);
    }

    // the public pair route is the credential code's route — no JWT and no role gate
    expect(routes['POST /reactor-chrome/bridge/pair']).not.toContain(requireChromeBridgeRole);
  });
});
