/**
 * A tool that calls a workflow service method requires at least the roles of the
 * GraphQL field that calls that method (`ai/macro/workflow/workflowDoorRoles.ts`).
 * The tool admits no one the GraphQL field would refuse.
 */
import { describe, it, expect, jest } from '@jest/globals';
import { MacroRegistry } from '../../ai/macro';
import { decideMacroRun } from '../../services/reactor/macroAccess';
import {
  WORKFLOW_CONTROL_ROLES,
  WORKFLOW_OPERATIONS_ROLES,
  WORKFLOW_SAVE_ROLES,
} from '../../ai/macro/workflow/workflowDoorRoles';
import { getWorkflowStats } from '../../ai/macro/workflow/getWorkflowStats.macro';
import { getWorkflow } from '../../ai/macro/workflow/getWorkflow.macro';

const rolesOf = (name: string): string[] => ((MacroRegistry as any[]).find((m) => m.name === name)?.roles || []);
const caller = (roles: string[]) => ({ hasAnyRole: (required: string[]) => required.some((r) => roles.includes(r)) });

describe('workflow tools admit no one their GraphQL door refuses', () => {
  it.each([
    ['saveWorkflowYaml', WORKFLOW_SAVE_ROLES],
    ['deleteWorkflowDefinition', WORKFLOW_SAVE_ROLES],
    ['controlWorkflowInstance', WORKFLOW_CONTROL_ROLES],
    ['listWorkflowSchedules', WORKFLOW_OPERATIONS_ROLES],
  ])('%s declares only roles of its door', (name, doorRoles) => {
    const roles = rolesOf(name as string);
    expect(roles.length).toBeGreaterThan(0);
    for (const role of roles) expect(doorRoles).toContain(role);
  });

  it('a developer cannot save a workflow definition through the tool', () => {
    expect(decideMacroRun(MacroRegistry, 'saveWorkflowYaml', caller(['USER', 'DEVELOPER'])).allowed).toBe(false);
    expect(decideMacroRun(MacroRegistry, 'saveWorkflowYaml', caller(['WORKFLOW_ADMIN'])).allowed).toBe(true);
  });

  it('getWorkflowStats leaves out metrics and system status for a caller without an operations role', async () => {
    const service = {
      getWorkflowExecutionStats: jest.fn(async () => ({ total: 1 })),
      getWorkflowMetrics: jest.fn(async () => ({ m: 1 })),
      getSystemStatus: jest.fn(async () => ({ s: 1 })),
    };
    const ctx: any = { ...caller(['USER', 'DEVELOPER']), getService: () => service, log: jest.fn() };
    const result: any = await getWorkflowStats({ includeMetrics: true, includeSystemStatus: true } as any, { context: ctx } as any);
    expect(result.stats).toEqual({ total: 1 });
    expect(result.metrics).toBeUndefined();
    expect(result.systemStatus).toBeUndefined();
    expect(result.metricsRefused).toMatch(/WORKFLOW_OPERATOR/);
    expect(service.getWorkflowMetrics).not.toHaveBeenCalled();
    expect(service.getSystemStatus).not.toHaveBeenCalled();

    const operatorCtx: any = { ...caller(['WORKFLOW_OPERATOR']), getService: () => service, log: jest.fn() };
    const operator: any = await getWorkflowStats({ includeMetrics: true, includeSystemStatus: true } as any, { context: operatorCtx } as any);
    expect(operator.metrics).toEqual({ m: 1 });
    expect(operator.systemStatus).toEqual({ s: 1 });
  });

  it('getWorkflow by id looks up through the workflows query, not workflowWithId', async () => {
    const service = {
      getWorkflowWithId: jest.fn(),
      getWorkflows: jest.fn(async () => ({ workflows: [{ nameSpace: 'reactor', name: 'X', version: '1.0.0' }] })),
    };
    const ctx: any = { ...caller(['DEVELOPER']), getService: () => service, log: jest.fn() };
    const found: any = await getWorkflow({ id: 'reactor.X@1.0.0' } as any, { context: ctx } as any);
    const missing: any = await getWorkflow({ id: 'reactor.Y@1.0.0' } as any, { context: ctx } as any);
    expect(found.success).toBe(true);
    expect(missing.success).toBe(false);
    expect(service.getWorkflowWithId).not.toHaveBeenCalled();
    expect(service.getWorkflows).toHaveBeenCalledWith(
      { nameSpace: 'reactor', name: 'X', version: '1.0.0' }, { page: 1, limit: 10 }, { includeStatistics: true });
  });
});
