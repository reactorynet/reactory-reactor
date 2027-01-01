/**
 * What the `svc` macro may call.
 *
 * `svc` calls a method of a registered service with the caller's context. A
 * caller reaches through it only what they could reach through that service's
 * own door:
 *
 *  - A method on `SVC_METHOD_ALLOW_LIST` may be called by a caller who holds one
 *    of the roles listed with it: the roles of the GraphQL field that calls the
 *    same method. The service applies the workflow access rules itself.
 *  - The services in `SVC_DOOR_ONLY_SERVICES` are reached only through the
 *    allow-list, whatever the caller's roles.
 *  - Any other method of any other service needs a platform role
 *    (`SVC_PLATFORM_ROLES`), read from the user record as the server reads it.
 *  - A service is resolved (`get` without a method) only for a caller who may call
 *    at least one of its methods by these rules.
 *  - Only a service's own methods can be called: not a name that starts with `_`,
 *    not `constructor`, nothing inherited from `Object`.
 *  - `svc` passes no service properties: a service is always built as its own
 *    door builds it.
 */

/**
 * The platform roles, as the server defines them (`reactory-core`
 * `utils/platformRoles.ts`): carried on the user record, never by a membership.
 * `SYSTEM` is the system account's platform role.
 */
export const SVC_PLATFORM_ROLES: readonly string[] = ['SYSADMIN', 'SYSTEM'];

export const WORKFLOW_SERVICE_ID = 'core.ReactoryWorkflowService@1.0.0';

/**
 * Reached only through `SVC_METHOD_ALLOW_LIST`, whatever the caller's roles: the
 * services that hold workflows, runs, schedules and secrets, and this module's
 * services that act on workflows, runs, tools or files.
 */
export const SVC_DOOR_ONLY_SERVICES: readonly string[] = [
  WORKFLOW_SERVICE_ID,
  'core.WorkflowAccessService@1.0.0',
  'core.UserKeychainService@1.0.0',
  'core.WorkflowArchiveService@1.0.0',
  'reactory.WorkflowQueueListener@1.0.0',
  'reactor.WorkflowProgrammeService@1.0.0',
  'reactor.AgentContinuationService@1.0.0',
  'reactor.PersonaLoaderService@1.0.0',
  'reactor.ReactorPlaywrightService@1.0.0',
  'reactor.ReactorMacroService@1.0.0',
  'reactor.ShellSessionManager@1.0.0',
  'reactor.ReactorProjectService@1.0.0',
  'reactor.ToolConfigService@1.0.0',
];

const ANY_USER = ['USER'];
const WORKFLOW_ADMINS_AND_OPERATORS = ['ADMIN', 'WORKFLOW_ADMIN', 'WORKFLOW_OPERATOR'];

/**
 * `serviceId` → method → roles. Reads only: starting, controlling, scheduling and
 * changing workflows have their own tools, each through the same service doors.
 * The roles are the `@roles` of the GraphQL field in
 * `reactory-core/resolvers/Workflow/WorkflowResolver.ts` that calls the method.
 */
export const SVC_METHOD_ALLOW_LIST: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  [WORKFLOW_SERVICE_ID]: {
    getWorkflows: ANY_USER, // workflows
    getWorkflow: ANY_USER, // workflow
    getWorkflowYamlDefinition: ANY_USER, // workflowYamlDefinition
    getWorkflowInstances: ANY_USER, // workflowInstances
    getWorkflowInstance: ANY_USER, // workflowInstance
    getWorkflowHistory: ANY_USER, // workflowExecutionHistory
    getWorkflowHistoryById: ANY_USER, // workflowExecutionHistoryById
    getWorkflowHistoryByDefinitionId: ANY_USER, // workflowExecutionHistoryByDefinitionId
    searchWorkflowHistory: ANY_USER, // searchWorkflowExecutionHistory
    getRecentWorkflowExecutions: ANY_USER, // recentWorkflowExecutions
    getWorkflowExecutionStats: ANY_USER, // workflowExecutionStats
    getWorkflowStatus: ANY_USER, // workflowStatus
    getWorkflowRegistry: WORKFLOW_ADMINS_AND_OPERATORS, // workflowRegistry
    getWorkflowWithId: WORKFLOW_ADMINS_AND_OPERATORS, // workflowWithId
    getWorkflowSchedules: WORKFLOW_ADMINS_AND_OPERATORS, // workflowSchedules
    getWorkflowSchedulesForWorkflowId: WORKFLOW_ADMINS_AND_OPERATORS, // workflowSchedule
    getSystemStatus: WORKFLOW_ADMINS_AND_OPERATORS, // workflowSystemStatus
    getWorkflowMetrics: WORKFLOW_ADMINS_AND_OPERATORS, // workflowMetrics
  },
};

export interface SvcCallDecision {
  allowed: boolean;
  /** Always false: `svc` passes no service properties. */
  passProps: boolean;
  reason?: string;
}

const FORBIDDEN_METHOD_NAMES = new Set([
  'constructor',
  '__proto__',
  'prototype',
  ...Object.getOwnPropertyNames(Object.prototype),
]);

/** Whether the user record carries a platform role (memberships do not count). */
export function holdsPlatformRole(context: any): boolean {
  const roles = context?.user?.roles;
  return Array.isArray(roles) && roles.some((role: unknown) => typeof role === 'string' && SVC_PLATFORM_ROLES.includes(role));
}

function holdsAny(context: any, roles: readonly string[]): boolean {
  if (!context || typeof context.hasAnyRole !== 'function') return false;
  try {
    return context.hasAnyRole([...roles]) === true;
  } catch {
    return false;
  }
}

/** Whether `method` names a callable method of the service itself, not of `Object`. */
export function isCallableServiceMethod(service: any, method: string): boolean {
  if (!service || typeof method !== 'string' || method.length === 0) return false;
  if (method.startsWith('_') || FORBIDDEN_METHOD_NAMES.has(method)) return false;
  return typeof service[method] === 'function';
}

/** Decides whether the caller may call `method` on `serviceId` through `svc`. */
export function decideServiceMethodCall(serviceId: string, method: string, context: any): SvcCallDecision {
  if (typeof method !== 'string' || method.length === 0 || method.startsWith('_') || FORBIDDEN_METHOD_NAMES.has(method)) {
    return { allowed: false, passProps: false, reason: `"${method}" is not a method that can be called.` };
  }
  const listed = SVC_METHOD_ALLOW_LIST[serviceId]?.[method];
  if (listed && holdsAny(context, listed)) {
    return { allowed: true, passProps: false };
  }
  if (SVC_DOOR_ONLY_SERVICES.includes(serviceId)) {
    return {
      allowed: false,
      passProps: false,
      reason: listed
        ? `Calling ${serviceId}.${method} needs one of the roles ${listed.join(', ')}.`
        : `${serviceId}.${method} cannot be called through svc. Use the workflow tools, which go through the service's own doors.`,
    };
  }
  if (holdsPlatformRole(context)) {
    return { allowed: true, passProps: false };
  }
  return {
    allowed: false,
    passProps: false,
    reason: `Calling ${serviceId}.${method} through svc needs a platform role (${SVC_PLATFORM_ROLES.join(', ')}).`,
  };
}

/** Whether the caller may resolve `serviceId` at all: they may call at least one of its methods. */
export function mayResolveService(serviceId: string, context: any): boolean {
  const listed = SVC_METHOD_ALLOW_LIST[serviceId];
  if (listed && Object.values(listed).some((roles) => holdsAny(context, roles))) return true;
  return !SVC_DOOR_ONLY_SERVICES.includes(serviceId) && holdsPlatformRole(context);
}
