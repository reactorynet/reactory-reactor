/**
 * Finding one registered workflow by its full id, through a door every
 * signed-in user has.
 *
 * Agent tooling may call a workflow service method only when the caller holds at
 * least the roles of the GraphQL field that calls that method (see
 * `docs/agent-tooling-access.md`). `getWorkflowWithId` is behind
 * `workflowWithId`, which only workflow administrators and operators may use, so
 * tools that act for any user look a workflow up with `getWorkflows` (the
 * `workflows` query, open to USER) filtered to the exact name and version. The
 * service lists only workflows the caller may view, so an unknown workflow and
 * one the caller may not see are both "not found".
 */

/** `nameSpace.name@version` → its parts, or undefined when the id is not of that form. */
export function parseWorkflowId(workflowId: string): { nameSpace: string; name: string; version: string } | undefined {
  const id = String(workflowId || '');
  const at = id.lastIndexOf('@');
  if (at <= 0) return undefined;
  const qualified = id.slice(0, at);
  const version = id.slice(at + 1);
  const dot = qualified.lastIndexOf('.');
  if (dot <= 0 || dot === qualified.length - 1 || !version) return undefined;
  return { nameSpace: qualified.slice(0, dot), name: qualified.slice(dot + 1), version };
}

/**
 * The registered workflow `workflowId` names, if the caller may view it;
 * otherwise undefined. `options` is passed to `getWorkflows` (for example
 * `{ includeStatistics: true }`).
 */
export async function findVisibleWorkflow(
  workflowService: any,
  workflowId: string,
  options?: Record<string, unknown>,
): Promise<any | undefined> {
  const parts = parseWorkflowId(workflowId);
  if (!parts || !workflowService || typeof workflowService.getWorkflows !== 'function') return undefined;
  const result: any = await workflowService.getWorkflows(
    { nameSpace: parts.nameSpace, name: parts.name, version: parts.version },
    { page: 1, limit: 10 },
    options,
  );
  return (result?.workflows || []).find(
    (w: any) => `${w?.nameSpace}.${w?.name}@${w?.version}` === workflowId,
  );
}
