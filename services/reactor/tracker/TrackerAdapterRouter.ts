import Reactory from '@reactorynet/reactory-core';
import { service } from '@reactory/server-core/application/decorators/service';
import { ITrackerDescriptor, ITrackerResult, TrackerAdapterMethod } from './types';

/**
 * The ONLY tracker map in the system (reactory-atlassian spec §12.0).
 *
 * `service_invoke` resolves templates in its `service:` and `method:` fields, so a
 * child step written as `service: ${input.tracker.serviceId}` would let whoever
 * starts the child pick any registered service, executed as the programme owner.
 * The child therefore calls this router with literal names, and the router picks
 * the adapter from this frozen, code-reviewed table. Adding a tracker is a code
 * change here, never an input.
 */
export const TRACKER_ADAPTERS: Readonly<Record<string, string>> = Object.freeze({
  jira: 'atlassian.JiraWorkflowService@1.0.0',
  support: 'reactor.SupportTrackerAdapter@1.0.0',
});

const TEMPLATE_TOKEN = '$' + '{';
const MAX_ERROR_MESSAGE = 300;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

type ParsedTracker = { tracker: ITrackerDescriptor } | { error: string };

/**
 * `service_invoke` interpolates every string param, so `tracker: ${input.tracker}`
 * arrives as JSON TEXT, not an object. Accept either, and refuse anything that is
 * not a descriptor: an unresolved template, an array, a scalar, a missing kind.
 */
export function parseTrackerDescriptor(raw: unknown): ParsedTracker {
  let value: unknown = raw;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text || text.includes(TEMPLATE_TOKEN)) return { error: 'invalid_tracker' };
    try {
      value = JSON.parse(text);
    } catch {
      return { error: 'invalid_tracker' };
    }
  }
  if (!isPlainObject(value)) return { error: 'invalid_tracker' };
  // An old-shaped descriptor that still names a service must fail loudly, not be ignored.
  if (Object.prototype.hasOwnProperty.call(value, 'serviceId')) return { error: 'tracker_service_id_forbidden' };
  if (typeof value.kind !== 'string' || !value.kind.trim()) return { error: 'invalid_tracker' };
  return { tracker: value as unknown as ITrackerDescriptor };
}

/** The adapter service id for a kind, or null. Own keys only: `__proto__` is not a kind. */
export function adapterServiceIdFor(kind: string): string | null {
  return Object.prototype.hasOwnProperty.call(TRACKER_ADAPTERS, kind) ? TRACKER_ADAPTERS[kind] : null;
}

const boundedMessage = (error: unknown): string => {
  const text = error instanceof Error ? error.message : String(error);
  return text.length > MAX_ERROR_MESSAGE ? text.slice(0, MAX_ERROR_MESSAGE) + '…' : text;
};

/**
 * `reactor.TrackerAdapterRouter@1.0.0` — the one fixed service the shared child
 * `reactor.ProcessAIWorkItem@1.0.0` calls for tracker events.
 *
 * It exposes exactly the five tracker adapter methods (§12.1). Each forwards the
 * single params object to the adapter selected by `tracker.kind`, with `tracker`
 * parsed into an object and nothing else changed, and returns the adapter's
 * result. It never throws: every refusal is `{ ok: false, error }`, so a workflow
 * gate on `result.ok` is reliable.
 */
@service({
  id: 'reactor.TrackerAdapterRouter@1.0.0',
  nameSpace: 'reactor',
  name: 'TrackerAdapterRouter',
  version: '1.0.0',
  description:
    'Routes tracker events from the shared AI engineering child to the adapter for the run\'s tracker kind, through a fixed allowlist.',
  serviceType: 'workflow',
})
class TrackerAdapterRouter {
  context: Reactory.Server.IReactoryContext;

  constructor(_props: Reactory.Service.IReactoryServiceProps, context: Reactory.Server.IReactoryContext) {
    this.context = context;
  }

  async addRunComment(params: unknown): Promise<ITrackerResult> {
    return routeTrackerCall(this.context, 'addRunComment', params);
  }

  async transitionRun(params: unknown): Promise<ITrackerResult> {
    return routeTrackerCall(this.context, 'transitionRun', params);
  }

  async recordRunState(params: unknown): Promise<ITrackerResult> {
    return routeTrackerCall(this.context, 'recordRunState', params);
  }

  async resolveTaskAssignee(params: unknown): Promise<ITrackerResult> {
    return routeTrackerCall(this.context, 'resolveTaskAssignee', params);
  }

  async completeRun(params: unknown): Promise<ITrackerResult> {
    return routeTrackerCall(this.context, 'completeRun', params);
  }
}

/** Kept outside the class so the router's prototype carries only the five methods. */
export async function routeTrackerCall(
  context: Reactory.Server.IReactoryContext | undefined,
  method: TrackerAdapterMethod,
  params: unknown,
): Promise<ITrackerResult> {
  if (!isPlainObject(params)) return refuse(context, method, 'invalid_params');

  const parsed = parseTrackerDescriptor(params.tracker);
  if ('error' in parsed) return refuse(context, method, parsed.error);
  const { tracker } = parsed;

  const serviceId = adapterServiceIdFor(tracker.kind);
  if (!serviceId) return refuse(context, method, 'unknown_tracker', tracker.kind);

  let adapter: any = null;
  try {
    adapter = typeof context?.getService === 'function' ? context.getService(serviceId) : null;
  } catch {
    adapter = null;
  }
  if (!adapter || typeof adapter[method] !== 'function') {
    return refuse(context, method, 'adapter_unavailable', tracker.kind);
  }

  try {
    const result = await adapter[method]({ ...params, tracker });
    if (!isPlainObject(result)) return { ok: false, error: 'adapter_invalid_result' };
    return result as ITrackerResult;
  } catch (error) {
    log(context, 'warning', `${method} failed in the ${tracker.kind} tracker adapter: ${boundedMessage(error)}`);
    return { ok: false, error: 'adapter_error', message: boundedMessage(error) };
  }
}

function refuse(
  context: Reactory.Server.IReactoryContext | undefined,
  method: TrackerAdapterMethod,
  error: string,
  kind?: string,
): ITrackerResult {
  // The descriptor itself is never logged: it is workflow input.
  const suffix = kind ? ` (kind '${String(kind).slice(0, 40)}')` : '';
  log(context, 'warning', `TrackerAdapterRouter.${method} refused: ${error}${suffix}`);
  return { ok: false, error };
}

function log(context: Reactory.Server.IReactoryContext | undefined, level: string, message: string): void {
  try {
    (context as any)?.log?.(message, {}, level, 'TrackerAdapterRouter');
  } catch {
    // logging must never change the routing result
  }
}

export default TrackerAdapterRouter;
