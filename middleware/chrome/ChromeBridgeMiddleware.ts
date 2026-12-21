import type Express from 'express';
import type http from 'http';
import passport from 'passport';
import logger from '@reactory/server-core/logging';
import ReactoryContextProvider from '@reactory/server-core/context/ReactoryContextProvider';
import ReactorChromeBridgeService, {
  CHROME_BRIDGE_SERVICE_ID,
} from '../../services/chrome/ReactorChromeBridgeService';
import { ChromeBridgeError } from '../../services/chrome/ChromeBridgeGateway';
import { hasAnyContextRole } from '../../services/reactor/access';

/** Base path for the HTTP pairing routes. The WS endpoint is the same path (upgrade). */
export const CHROME_BRIDGE_ROUTE = '/reactor-chrome/bridge';

let servicePromise: Promise<ReactorChromeBridgeService> | null = null;

/**
 * Remove trailing '/' from a string without a regular expression.
 *
 * `value.replace(/\/+$/, '')` is quadratic on a long run of slashes that is
 * not at the end (the engine retries from every starting position):
 * CodeQL js/polynomial-redos. This value includes the request `Host` header,
 * so it must stay linear — walk back over the run instead.
 */
export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47 /* '/' */) end -= 1;
  return value.slice(0, end);
}

/**
 * Public bridge info the pairing page needs:
 *  - `extensionUrl`: the Reactory Browser Bridge extension install link. Supplied
 *    by the server through REACTORY_CHROME_EXTENSION_URL so the link is an
 *    operator concern, not a client build constant. Empty string when unset.
 *  - `serverUrl`: the API root the extension should be pointed at (it derives
 *    ws(s)://<host>/reactor-chrome/bridge from it).
 */
export function chromeBridgeInfo(req?: any): { extensionUrl: string; serverUrl: string } {
  const extensionUrl = String(process.env.REACTORY_CHROME_EXTENSION_URL || '').trim();
  const configured = String(process.env.API_URI_ROOT || '').trim();
  const fromRequest =
    req && req.protocol && req.get ? `${req.protocol}://${req.get('host')}` : '';
  const serverUrl = trimTrailingSlashes(configured || fromRequest);
  return { extensionUrl, serverUrl };
}

/**
 * Resolve the singleton bridge service through a system context.
 *
 * Deferred (not resolved at import time) because middleware configuration runs
 * during server bootstrap, before `startup()` has completed. The first request
 * or the first upgrade attempt sees a fully started server.
 */
export function resolveChromeBridgeService(): Promise<ReactorChromeBridgeService> {
  if (!servicePromise) {
    servicePromise = (async () => {
      const context = await ReactoryContextProvider(null, {});
      const service = context.getService<ReactorChromeBridgeService>(CHROME_BRIDGE_SERVICE_ID);
      if (!service) {
        throw new Error(`Chrome bridge service ${CHROME_BRIDGE_SERVICE_ID} is not registered`);
      }
      return service;
    })();
    servicePromise.catch(() => {
      servicePromise = null; // allow a later call to retry
    });
  }
  return servicePromise;
}

/** Map a service/domain error to an HTTP status. */
function statusOf(error: unknown): number {
  if (error instanceof ChromeBridgeError) {
    switch (error.code) {
      case 'AUTH_FAILED':
        return 401;
      case 'RATE_LIMITED':
        return 429;
      case 'POLICY_BLOCKED':
        return 409;
      case 'NOT_FOUND':
        return 404;
      case 'TIMEOUT':
        return 504;
      default:
        return 500;
    }
  }
  return 500;
}

function userIdOf(req: any): string | null {
  const context = req?.context;
  const id = context?.user?._id ?? context?.user?.id ?? null;
  return id ? String(id) : null;
}

/** Roles allowed to use the bridge HTTP surface (matches the chrome_* macros and pages). */
export const CHROME_BRIDGE_ROLES = ['ADMIN', 'DEVELOPER', 'CHROME_USER'];

/**
 * Role gate for the signed-in bridge routes.
 *
 * The pages and the chrome_* macros are restricted to ADMIN / DEVELOPER /
 * CHROME_USER; without this check any signed-in USER could mint a pairing code
 * and pair a browser. The public /pair route is deliberately not gated — the
 * single-use code is its credential.
 */
export function requireChromeBridgeRole(req: any, res: any, next: any): void {
  const context = req?.context;
  if (!hasAnyContextRole(context, CHROME_BRIDGE_ROLES)) {
    res.status(403).json({
      error: 'You need a role that can use the Chrome Browser Bridge (ADMIN, DEVELOPER or CHROME_USER).',
      code: 'FORBIDDEN',
    });
    return;
  }
  next();
}

function sendError(res: any, error: unknown): void {
  const status = statusOf(error);
  const message =
    error instanceof ChromeBridgeError
      ? error.message
      : status === 500
        ? 'The request could not be completed'
        : (error as Error)?.message || 'error';
  if (status === 500) logger.error('[ChromeBridge] request failed', { error: (error as Error)?.message });
  res.status(status).json({ error: message, code: error instanceof ChromeBridgeError ? error.code : undefined });
}

const ChromeBridgeMiddleware = async (app: Express.Application, httpServer: http.Server): Promise<void> => {
  // ── WebSocket gateway (upgrade on /reactor-chrome/bridge) ─────────────────
  try {
    const service = await resolveChromeBridgeService();
    service.attachGateway(httpServer);
    logger.info('[ChromeBridge] gateway attached on /reactor-chrome/bridge');
  } catch (error) {
    // Do not block server start: routes still fail loudly with a clear message.
    logger.error('[ChromeBridge] could not attach gateway', { error: (error as Error)?.message });
  }

  // ── pairing code — signed-in user ─────────────────────────────────────────
  app.post(
    `${CHROME_BRIDGE_ROUTE}/pairing-code`,
    passport.authenticate('jwt', { session: false }),
    requireChromeBridgeRole,
    async (req: any, res: any) => {
      try {
        const userId = userIdOf(req);
        if (!userId) return res.status(401).json({ error: 'authentication required' });
        const service = await resolveChromeBridgeService();
        res.json(service.issuePairingCode(userId));
      } catch (error) {
        sendError(res, error);
      }
    },
  );

  // ── pair — extension presents the code it was given ───────────────────────
  // No JWT: the pairing code is the credential (short-lived, single-use).
  app.post(`${CHROME_BRIDGE_ROUTE}/pair`, async (req: any, res: any) => {
    try {
      const service = await resolveChromeBridgeService();
      const body = req.body || {};
      const result = await service.pairDevice(
        String(body.code || ''),
        {
          deviceId: body.deviceId,
          label: body.label,
          browser: body.browser,
          profile: body.profile,
        },
        { attemptKey: String(req.ip || 'global') },
      );
      // The token is returned exactly once, here.
      res.json({ deviceId: result.deviceId, token: result.token, label: result.label });
    } catch (error) {
      sendError(res, error);
    }
  });

  // ── devices — signed-in user ──────────────────────────────────────────────
  app.get(
    `${CHROME_BRIDGE_ROUTE}/devices`,
    passport.authenticate('jwt', { session: false }),
    requireChromeBridgeRole,
    async (req: any, res: any) => {
      try {
        const userId = userIdOf(req);
        if (!userId) return res.status(401).json({ error: 'authentication required' });
        const service = await resolveChromeBridgeService();
        res.json({ devices: await service.listDevices(userId) });
      } catch (error) {
        sendError(res, error);
      }
    },
  );

  app.delete(
    `${CHROME_BRIDGE_ROUTE}/devices/:deviceId`,
    passport.authenticate('jwt', { session: false }),
    requireChromeBridgeRole,
    async (req: any, res: any) => {
      try {
        const userId = userIdOf(req);
        if (!userId) return res.status(401).json({ error: 'authentication required' });
        const service = await resolveChromeBridgeService();
        const revoked = await service.revokeDevice(userId, String(req.params.deviceId));
        if (!revoked) return res.status(404).json({ error: 'device not found' });
        res.json({ revoked: true });
      } catch (error) {
        sendError(res, error);
      }
    },
  );

  // ── bridge info — signed-in user ──────────────────────────────────────────
  // The pairing page reads the extension install link (REACTORY_CHROME_EXTENSION_URL)
  // and the API root from here. The env-var query is ADMIN-only; this route lets
  // DEVELOPER / CHROME_USER see what they need to pair a browser.
  app.get(
    `${CHROME_BRIDGE_ROUTE}/info`,
    passport.authenticate('jwt', { session: false }),
    requireChromeBridgeRole,
    async (req: any, res: any) => {
      try {
        const userId = userIdOf(req);
        if (!userId) return res.status(401).json({ error: 'authentication required' });
        res.json(chromeBridgeInfo(req));
      } catch (error) {
        sendError(res, error);
      }
    },
  );

  // ── sessions — signed-in user ─────────────────────────────────────────────
  app.get(
    `${CHROME_BRIDGE_ROUTE}/sessions`,
    passport.authenticate('jwt', { session: false }),
    requireChromeBridgeRole,
    async (req: any, res: any) => {
      try {
        const userId = userIdOf(req);
        if (!userId) return res.status(401).json({ error: 'authentication required' });
        const service = await resolveChromeBridgeService();
        res.json({ sessions: service.listSessions(userId) });
      } catch (error) {
        sendError(res, error);
      }
    },
  );
};

const ChromeBridgeMiddlewareDefinition: Reactory.Server.ReactoryMiddlewareDefinition = {
  nameSpace: 'reactor',
  name: 'ChromeBridgeMiddleware',
  version: '1.0.0',
  description: 'WebSocket gateway and pairing routes for the Chrome Browser Bridge',
  component: ChromeBridgeMiddleware,
  ordinal: 22,
  type: 'configuration',
  async: true,
};

export default ChromeBridgeMiddlewareDefinition;
