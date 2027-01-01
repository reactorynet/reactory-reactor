/**
 * Agent tooling reaches workflows only through the workflow service, with the
 * caller's own context, so the workflow access rules decide.
 *
 * These tests drive the host server's real `core.ReactoryWorkflowService@1.0.0`
 * and `core.WorkflowAccessService@1.0.0`; only the workflow runner is replaced by
 * plain data (`__tests__/support/workflowServiceHarness.ts`). Three workflows:
 * one every user may run, one locked to workflow administrators (a plain user and
 * a developer may not see it), and one owned in another client.
 *
 * The access model grants `view` and `execute` on a workflow together, so a
 * workflow a caller may view but not run does not exist against the real access
 * service. That case uses the real workflow service with an access service that
 * answers `view` and refuses `execute`, to show the module asks for `execute`.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

const mockRunnerHolder: { current: any } = { current: null };

jest.mock('@reactory/server-modules/reactory-core/workflow/WorkflowRunner/WorkflowRunner', () => ({
  WorkflowRunner: { getInstance: jest.fn(() => mockRunnerHolder.current) },
}));

import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  CLIENT,
  DEVELOPER,
  LOCKED_WORKFLOW,
  OPEN_WORKFLOW,
  OTHER_CLIENT,
  OTHER_CLIENT_WORKFLOW,
  OTHER_USER,
  PLAIN_USER,
  WORKFLOW_ADMIN,
  WORKFLOW_SERVICE_ID,
  contextFor,
  mockRunner,
  resetRunner,
  run,
  workflowId,
} from '../support/workflowServiceHarness';
import {
  WORKFLOW_ACCESS_SERVICE_ID,
  WorkflowAccessService,
} from '@reactory/server-modules/reactory-core/workflow/access/WorkflowAccessService';
import { listWorkflows } from '../../ai/macro/workflow/listWorkflows.macro';
import { getWorkflowYaml } from '../../ai/macro/workflow/getWorkflowYaml.macro';
import { getWorkflowHistory } from '../../ai/macro/workflow/getWorkflowHistory.macro';
import { executeYamlWorkflow } from '../../ai/macro/workflow/executeYaml.macro';
import { ServiceRegister } from '../../ai/macro/workflow/macro';
import WorkflowProgrammeService, { WORKFLOW_SERVICE_ID as PROGRAMME_WORKFLOW_SERVICE_ID } from '../../services/reactor/WorkflowProgrammeService';
import ReactorProjectService from '../../services/ReactorProjectService';
import { InMemoryProgrammeStore } from '../../services/reactor/__tests__/support/InMemoryProgrammeStore';

const runner = mockRunner();
mockRunnerHolder.current = runner;

const OPEN_ID = workflowId(OPEN_WORKFLOW);
const LOCKED_ID = workflowId(LOCKED_WORKFLOW);
const OTHER_CLIENT_ID = workflowId(OTHER_CLIENT_WORKFLOW);

const MY_RUN = run('run-mine', DEVELOPER, CLIENT.key);
const COLLEAGUE_RUN = run('run-colleague', OTHER_USER, CLIENT.key);
const OTHER_CLIENT_RUN = run('run-other-client', { _id: 'a00000000000000000000009', email: 'x@example.test' }, OTHER_CLIENT.key);

/** An access service that lets the caller see a workflow but not run it. */
class ViewOnlyAccessService extends WorkflowAccessService {
  decide(permission: any, resource: any, principal: any): any {
    if (resource?.kind === 'workflow' && permission === 'execute') {
      return { allowed: false, rule: 'test-view-only', reason: 'view only', step: 0 };
    }
    return super.decide(permission, resource, principal);
  }
}
const viewOnly = { [WORKFLOW_ACCESS_SERVICE_ID]: (ctx: any) =>
  new ViewOnlyAccessService({ platformDefault: 'legacy-open', findTeamIds: async () => [], findBusinessUnits: async () => [] } as any, ctx) };

const state = (context: any): any => ({ context, vars: {}, history: [] });

let tmpDir: string;

beforeEach(() => {
  jest.clearAllMocks();
  resetRunner(runner, [OPEN_WORKFLOW, LOCKED_WORKFLOW, OTHER_CLIENT_WORKFLOW], [MY_RUN, COLLEAGUE_RUN, OTHER_CLIENT_RUN]);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tooling-'));
});

const yamlFileFor = (w: any): string => {
  const file = path.join(tmpDir, `${w.name}.yaml`);
  fs.writeFileSync(file, [
    `nameSpace: ${w.nameSpace}`, `name: ${w.name}`, `version: ${w.version}`,
    'steps:', '  - id: s', '    type: log', '    config:', '      message: hi', '',
  ].join('\n'));
  return file;
};

// ── reading workflows ────────────────────────────────────────────────────────

describe('workflow tools read only what the caller may see', () => {
  it('lists the open workflow, and neither the locked one nor another client\'s', async () => {
    const result: any = await listWorkflows({ limit: 50 } as any, state(contextFor(DEVELOPER)));
    const ids = result.workflows.map((w: any) => `${w.nameSpace}.${w.name}@${w.version}`);
    expect(ids).toContain(OPEN_ID);
    expect(ids).not.toContain(LOCKED_ID);
    expect(ids).not.toContain(OTHER_CLIENT_ID);
  });

  it('a workflow administrator lists the locked one too', async () => {
    const result: any = await listWorkflows({ limit: 50 } as any, state(contextFor(WORKFLOW_ADMIN)));
    expect(result.workflows.map((w: any) => w.name)).toContain('LockedThing');
  });

  it('reads no YAML of a workflow the caller may not view, as for an unknown one', async () => {
    const locked: any = await getWorkflowYaml({ nameSpace: 'reactor', name: 'LockedThing', version: '1.0.0', includeSource: true } as any, state(contextFor(DEVELOPER)));
    const other: any = await getWorkflowYaml({ nameSpace: OTHER_CLIENT_WORKFLOW.nameSpace, name: 'TheirThing', version: '1.0.0', includeSource: true } as any, state(contextFor(DEVELOPER)));
    for (const answer of [locked, other]) {
      expect(answer.loadStatus === 'NOT_FOUND' || answer.success === false).toBe(true);
      expect(answer.yamlSource).toBeUndefined();
    }
  });
});

// ── reading runs ─────────────────────────────────────────────────────────────

describe('run reads follow the run rule', () => {
  it('reads the caller\'s own run by id', async () => {
    const result: any = await getWorkflowHistory({ instanceId: 'run-mine' } as any, state(contextFor(DEVELOPER)));
    expect(result.success).toBe(true);
  });

  it('does not read a colleague\'s run, nor another client\'s, by id', async () => {
    for (const id of ['run-colleague', 'run-other-client']) {
      const result: any = await getWorkflowHistory({ instanceId: id } as any, state(contextFor(DEVELOPER)));
      expect(result.success).not.toBe(true);
      expect(JSON.stringify(result)).not.toContain('"secret"');
    }
  });

  it('a workflow administrator reads a colleague\'s run, but not another client\'s', async () => {
    const colleague: any = await getWorkflowHistory({ instanceId: 'run-colleague' } as any, state(contextFor(WORKFLOW_ADMIN)));
    const other: any = await getWorkflowHistory({ instanceId: 'run-other-client' } as any, state(contextFor(WORKFLOW_ADMIN)));
    expect(colleague.success).toBe(true);
    expect(other.success).not.toBe(true);
  });
});

// ── catalog job status (rule 5) ──────────────────────────────────────────────

describe('ReactorCatalogJobStatus answers only for a run the caller may read', () => {
  const projectServiceFor = (who: any, partner: any = CLIENT): ReactorProjectService => {
    const svc: any = Object.create(ReactorProjectService.prototype);
    svc.context = contextFor(who, partner);
    return svc;
  };

  it('answers for the caller\'s own run', async () => {
    const status = await projectServiceFor(DEVELOPER).getCatalogJobStatus('run-mine');
    expect(status?.jobId).toBe('run-mine');
    expect(status?.status).toBe('RUNNING');
  });

  it('says not found for a colleague\'s run, another client\'s run and an unknown id alike', async () => {
    const svc = projectServiceFor(DEVELOPER);
    expect(await svc.getCatalogJobStatus('run-colleague')).toBeNull();
    expect(await svc.getCatalogJobStatus('run-other-client')).toBeNull();
    expect(await svc.getCatalogJobStatus('no-such-run')).toBeNull();
  });

  it('a workflow administrator of the client reads a colleague\'s run, not another client\'s', async () => {
    const svc = projectServiceFor(WORKFLOW_ADMIN);
    expect((await svc.getCatalogJobStatus('run-colleague'))?.jobId).toBe('run-colleague');
    expect(await svc.getCatalogJobStatus('run-other-client')).toBeNull();
  });

  it('never reads the runner directly', async () => {
    runner.getWorkflowInstance.mockReturnValue(COLLEAGUE_RUN);
    expect(await projectServiceFor(DEVELOPER).getCatalogJobStatus('run-colleague')).toBeNull();
  });
});

// ── starting workflows (rule 2) ──────────────────────────────────────────────

describe('executeYamlWorkflow starts only through the service\'s start path', () => {
  it('starts an open workflow as the caller', async () => {
    const result: any = await executeYamlWorkflow({ filePath: yamlFileFor(OPEN_WORKFLOW) } as any, state(contextFor(DEVELOPER)));
    expect(result.status).toBe('dispatched');
    expect(runner.startWorkflow).toHaveBeenCalledTimes(1);
    const [id, , , startContext] = runner.startWorkflow.mock.calls[0];
    expect(id).toBe(OPEN_ID);
    expect(startContext.user._id).toBe(DEVELOPER._id);
  });

  it('starts nothing for a workflow the caller may not view, nor for another client\'s', async () => {
    for (const w of [LOCKED_WORKFLOW, OTHER_CLIENT_WORKFLOW]) {
      const result: any = await executeYamlWorkflow({ filePath: yamlFileFor(w) } as any, state(contextFor(DEVELOPER)));
      expect(result.success).toBe(false);
    }
    expect(runner.startWorkflow).not.toHaveBeenCalled();
  });

  it('starts nothing for a workflow the caller may view but not run', async () => {
    const result: any = await executeYamlWorkflow({ filePath: yamlFileFor(OPEN_WORKFLOW) } as any, state(contextFor(DEVELOPER, CLIENT, viewOnly)));
    expect(result.success).toBe(false);
    expect(runner.startWorkflow).not.toHaveBeenCalled();
  });

  it('never loads a file into the runner: an unregistered workflow is refused', async () => {
    const unknown = { nameSpace: 'reactor', name: 'FromAFile', version: '9.9.9' };
    const result: any = await executeYamlWorkflow({ filePath: yamlFileFor(unknown) } as any, state(contextFor(DEVELOPER)));
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not a registered workflow you can run/);
    expect(runner.registerWorkflow).not.toHaveBeenCalled();
    expect(runner.startWorkflow).not.toHaveBeenCalled();
  });
});

// ── svc (rule 3) ─────────────────────────────────────────────────────────────

describe('svc reaches the workflow service only through its allowed reads', () => {
  const svcCall = (who: any, func: string, funcParams: any[]) =>
    ServiceRegister({ action: 'get', nameSpace: 'core', name: 'ReactoryWorkflowService', version: '1.0.0', func, funcParams } as any, state(contextFor(who)));

  it('an allowed read still applies the run rule', async () => {
    const result: any = await svcCall(DEVELOPER, 'getWorkflowHistoryById', ['run-colleague']);
    expect(result.success).toBe(true);
    expect(result.data).toBeNull();
  });

  it('refuses methods outside the allow-list, for administrators too', async () => {
    for (const who of [DEVELOPER, WORKFLOW_ADMIN]) {
      for (const func of ['getWorkflowRunner', 'saveWorkflowDefinition', 'cancelWorkflowInstance', 'startWorkflow', 'constructor']) {
        const result: any = await svcCall(who, func, ['x']);
        expect(result.success).toBe(false);
      }
    }
    expect(runner.startWorkflow).not.toHaveBeenCalled();
    expect(runner.cancelWorkflowInstance).not.toHaveBeenCalled();
  });

  it('refuses a read whose door needs a role the caller lacks', async () => {
    const result: any = await svcCall(DEVELOPER, 'getWorkflowWithId', [LOCKED_ID]);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/needs one of the roles/);
  });
});

// ── programmes (rule 4) ──────────────────────────────────────────────────────

describe('a programme starts only a child its owner may run, through the start path', () => {
  const programmeServiceFor = (who: any, extra: Record<string, (ctx: any) => any> = {}): WorkflowProgrammeService => {
    const svc: any = Object.create(WorkflowProgrammeService.prototype);
    svc.context = contextFor(who, CLIENT, extra);
    svc.store = new InMemoryProgrammeStore();
    svc.ownerContextBuilder = jest.fn(async ({ userId }: any) => {
      const owner = [PLAIN_USER, DEVELOPER, OTHER_USER, WORKFLOW_ADMIN].find((u) => u._id === String(userId));
      return owner ? contextFor(owner, CLIENT, extra) : undefined;
    });
    return svc;
  };

  const create = (svc: WorkflowProgrammeService, childWorkflowId: string) =>
    svc.createProgramme({ name: 'Wave', childWorkflowId, packages: [{ id: 'p1' }] } as any) as Promise<any>;

  it('creates a programme for a child the caller may run', async () => {
    const result = await create(programmeServiceFor(PLAIN_USER), OPEN_ID);
    expect(result.created).toBe(true);
  });

  it('refuses a child the caller may not view, another client\'s, an unknown one, and a bare name', async () => {
    const svc = programmeServiceFor(PLAIN_USER);
    for (const id of [LOCKED_ID, OTHER_CLIENT_ID, 'reactor.NoSuch@1.0.0', 'OpenThing']) {
      const result = await create(svc, id);
      expect(result.created).toBe(false);
      expect(result.code).toBe('child_workflow_not_permitted');
    }
  });

  it('refuses a child the caller may view but not run', async () => {
    const result = await create(programmeServiceFor(PLAIN_USER, viewOnly), OPEN_ID);
    expect(result.created).toBe(false);
    expect(result.code).toBe('child_workflow_not_permitted');
  });

  const storedProgramme = (owner: any, childWorkflowId: string): any => ({
    programmeId: 'wave-1',
    name: 'Wave',
    state: 'active',
    ownerUserId: owner._id,
    ownerEmail: owner.email,
    partnerKey: CLIENT.key,
    childWorkflowId,
    packages: [],
  });
  const pkg: any = { id: 'p1', state: 'dispatching', attempt: 1 };

  it('starts the child as the owner, through the service', async () => {
    // The tick runs as a workflow administrator here: the child must still start as the owner.
    const svc = programmeServiceFor(WORKFLOW_ADMIN);
    await svc.startChild(storedProgramme(PLAIN_USER, OPEN_ID), pkg, 'd-1');
    expect(runner.startWorkflow).toHaveBeenCalledTimes(1);
    const [id, , , startContext] = runner.startWorkflow.mock.calls[0];
    expect(id).toBe(OPEN_ID);
    expect(startContext.user._id).toBe(PLAIN_USER._id);
  });

  it('a stored child id the owner may not run is refused at dispatch, even when the tick could run it', async () => {
    const svc = programmeServiceFor(WORKFLOW_ADMIN);
    await expect(svc.startChild(storedProgramme(PLAIN_USER, LOCKED_ID), pkg, 'd-1')).rejects.toThrow(/not registered/);
    await expect(svc.startChild(storedProgramme(PLAIN_USER, OTHER_CLIENT_ID), pkg, 'd-1')).rejects.toThrow(/not registered/);
    expect(runner.startWorkflow).not.toHaveBeenCalled();
  });

  it('a child the owner may view but not run is refused at dispatch', async () => {
    const svc = programmeServiceFor(WORKFLOW_ADMIN, viewOnly);
    await expect(svc.startChild(storedProgramme(PLAIN_USER, OPEN_ID), pkg, 'd-1')).rejects.toThrow();
    expect(runner.startWorkflow).not.toHaveBeenCalled();
  });

  it('never falls back to the tick\'s context when the owner\'s cannot be built', async () => {
    const svc: any = programmeServiceFor(WORKFLOW_ADMIN);
    svc.ownerContextBuilder = jest.fn(async () => undefined);
    await expect(svc.startChild(storedProgramme(PLAIN_USER, OPEN_ID), pkg, 'd-1')).rejects.toThrow(/could not act as the owner/);
    svc.ownerContextBuilder = jest.fn(async () => contextFor(WORKFLOW_ADMIN));
    await expect(svc.startChild(storedProgramme(PLAIN_USER, OPEN_ID), pkg, 'd-1')).rejects.toThrow(/could not act as the owner/);
    svc.ownerContextBuilder = jest.fn(async () => { throw new Error('user not found'); });
    await expect(svc.startChild(storedProgramme(PLAIN_USER, OPEN_ID), pkg, 'd-1')).rejects.toThrow(/user not found/);
    await expect(svc.startChild({ ...storedProgramme(PLAIN_USER, OPEN_ID), ownerUserId: undefined }, pkg, 'd-1')).rejects.toThrow(/records no owner/);
    expect(runner.startWorkflow).not.toHaveBeenCalled();
  });

  it('passes the owner\'s user id and client key to the context builder', async () => {
    const svc: any = programmeServiceFor(WORKFLOW_ADMIN);
    await svc.startChild(storedProgramme(PLAIN_USER, OPEN_ID), pkg, 'd-1');
    expect(svc.ownerContextBuilder).toHaveBeenCalledWith({ userId: PLAIN_USER._id, partnerKey: CLIENT.key });
  });

  it('uses the workflow service id the module documents', () => {
    expect(PROGRAMME_WORKFLOW_SERVICE_ID).toBe(WORKFLOW_SERVICE_ID);
  });
});

// ── reactor.AgentGitCommit (rule 7) ──────────────────────────────────────────

describe('reactor.AgentGitCommit carries a role lock', () => {
  const { loadYamlWorkflow } = require('@reactory/server-modules/reactory-core/workflow/YamlFlow/YamlToWorkflow');
  const GIT_COMMIT_ID = 'reactor.AgentGitCommit@1.0.0';
  let entry: any;
  const savedData = process.env.REACTORY_DATA;

  beforeEach(() => {
    // Loaded the way the module registers it: from this module's YAML, by the server's loader.
    process.env.REACTORY_DATA = tmpDir;
    entry = loadYamlWorkflow('reactor', 'AgentGitCommit', 'AgentGitCommit.yaml', '1.0.0', path.resolve(__dirname, '../../workflow'));
    process.env.REACTORY_DATA = savedData;
    resetRunner(runner, [{ ...entry, category: 'workflow' }]);
  });

  it('declares the roles in the definition', () => {
    expect(entry).toBeTruthy();
    expect(entry.roles).toEqual(['ADMIN', 'WORKFLOW_ADMIN', 'DEVELOPER', 'SYSADMIN', 'SYSTEM']);
  });

  it('a signed-in user without one of those roles cannot see or start it', async () => {
    const service: any = contextFor(PLAIN_USER).getService(WORKFLOW_SERVICE_ID);
    await expect(service.startWorkflow(GIT_COMMIT_ID, { input: {} })).rejects.toThrow(/Workflow not registered/);
    await expect(service.getWorkflowWithId(GIT_COMMIT_ID)).rejects.toThrow(/not found/);
    expect(runner.startWorkflow).not.toHaveBeenCalled();
  });

  it('a developer and a workflow administrator can start it', async () => {
    for (const who of [DEVELOPER, WORKFLOW_ADMIN]) {
      const service: any = contextFor(who).getService(WORKFLOW_SERVICE_ID);
      await service.startWorkflow(GIT_COMMIT_ID, { input: {} });
    }
    expect(runner.startWorkflow).toHaveBeenCalledTimes(2);
  });
});

describe('reactor.AgentGitWorktree carries the same role lock', () => {
  const { loadYamlWorkflow } = require('@reactory/server-modules/reactory-core/workflow/YamlFlow/YamlToWorkflow');

  it('declares the roles, and a signed-in user without one cannot start it', async () => {
    const savedData = process.env.REACTORY_DATA;
    process.env.REACTORY_DATA = tmpDir;
    const entry = loadYamlWorkflow('reactor', 'AgentGitWorktree', 'AgentGitWorktree.yaml', '1.0.0', path.resolve(__dirname, '../../workflow'));
    process.env.REACTORY_DATA = savedData;
    expect(entry.roles).toEqual(['ADMIN', 'WORKFLOW_ADMIN', 'DEVELOPER', 'SYSADMIN', 'SYSTEM']);
    resetRunner(runner, [{ ...entry, category: 'workflow' }]);
    const id = 'reactor.AgentGitWorktree@1.0.0';
    await expect((contextFor(PLAIN_USER).getService(WORKFLOW_SERVICE_ID) as any).startWorkflow(id, { input: {} }))
      .rejects.toThrow(/Workflow not registered/);
    await (contextFor(DEVELOPER).getService(WORKFLOW_SERVICE_ID) as any).startWorkflow(id, { input: {} });
    expect(runner.startWorkflow).toHaveBeenCalledTimes(1);
  });
});

// ── lookups by id use a door every user has (F1) ─────────────────────────────

describe('getWorkflow by id, against the real service', () => {
  const { getWorkflow } = require('../../ai/macro/workflow/getWorkflow.macro');

  it('finds the open workflow, and answers not found for the locked one and another client\'s', async () => {
    const ctx = contextFor(DEVELOPER);
    expect((await getWorkflow({ id: OPEN_ID }, state(ctx))).success).toBe(true);
    expect((await getWorkflow({ id: LOCKED_ID }, state(ctx))).success).toBe(false);
    expect((await getWorkflow({ id: OTHER_CLIENT_ID }, state(ctx))).success).toBe(false);
  });
});
