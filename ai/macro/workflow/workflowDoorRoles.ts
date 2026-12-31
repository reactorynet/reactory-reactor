/**
 * The roles of the workflow service's GraphQL doors.
 *
 * A tool that calls a workflow service method requires at least the roles of the
 * GraphQL field that calls that method
 * (`reactory-core/resolvers/Workflow/WorkflowResolver.ts`). Methods open to every
 * signed-in user (USER) need nothing here; the service applies the workflow access
 * rules.
 */

/** saveWorkflowDefinition, saveWorkflowYaml, deleteWorkflowDefinition. */
export const WORKFLOW_SAVE_ROLES: readonly string[] = ['ADMIN', 'WORKFLOW_ADMIN'];

/** workflowSystemStatus, workflowMetrics, workflowRegistry, workflowWithId, workflowSchedules, workflowSchedule. */
export const WORKFLOW_OPERATIONS_ROLES: readonly string[] = ['ADMIN', 'WORKFLOW_ADMIN', 'WORKFLOW_OPERATOR'];

/** pause/resume/cancelWorkflowInstance, signalWorkflowInstance, publishWorkflowEvent. */
export const WORKFLOW_CONTROL_ROLES: readonly string[] = ['WORKFLOW_ADMIN', 'WORKFLOW_OPERATOR'];

/** Whether the caller holds one of `roles`. A missing or throwing role check is a no. */
export function holdsAnyRole(context: any, roles: readonly string[]): boolean {
  if (!context || typeof context.hasAnyRole !== 'function') return false;
  try {
    return context.hasAnyRole([...roles]) === true;
  } catch {
    return false;
  }
}
