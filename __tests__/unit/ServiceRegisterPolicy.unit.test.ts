/**
 * The `svc` macro reaches a service method only as that service's own door
 * allows: an allow-list of workflow service reads (by the roles of the GraphQL
 * field that calls each); the door-only services only through that allow-list;
 * any other method for a platform role on the user record
 * (`ai/macro/workflow/serviceRegisterPolicy.ts`).
 */
import { describe, it, expect, jest } from '@jest/globals';
import { ServiceRegister } from '../../ai/macro/workflow/macro';
import {
  SVC_DOOR_ONLY_SERVICES,
  decideServiceMethodCall,
} from '../../ai/macro/workflow/serviceRegisterPolicy';

/** `roles` are membership roles of the current client; `recordRoles` sit on the user record. */
const caller = (roles: string[], services: Record<string, any> = {}, recordRoles: string[] = []) => {
  const getService = jest.fn((id: string, props?: any) => services[id] ? services[id](props) : undefined);
  return {
    user: { _id: 'u1', roles: recordRoles },
    hasAnyRole: (required: string[]) => required.some((role) => roles.includes(role)),
    getService,
    services: [],
  } as any;
};

const call = (context: any, id: string, func: string, funcParams: any[] = [], props?: any) => {
  const [, nameSpace, name, version] = /^([^.]+)\.([^@]+)@(.+)$/.exec(id) as RegExpExecArray;
  return ServiceRegister({ action: 'get', nameSpace, name, version, func, funcParams, props } as any, { context } as any) as Promise<any>;
};

describe('svc', () => {
  const other = () => ({ wipe: jest.fn(async () => 'wiped') });

  it('a developer cannot call methods of other services', async () => {
    const instance = other();
    const context = caller(['USER', 'DEVELOPER'], { 'core.SomeService@1.0.0': () => instance });
    const result = await call(context, 'core.SomeService@1.0.0', 'wipe', ['all']);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/platform role/);
    expect(instance.wipe).not.toHaveBeenCalled();
  });

  it('a client\'s administrator cannot either', async () => {
    const instance = other();
    const context = caller(['ADMIN', 'WORKFLOW_ADMIN'], { 'core.SomeService@1.0.0': () => instance });
    const result = await call(context, 'core.SomeService@1.0.0', 'wipe', ['all']);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/platform role/);
    expect(instance.wipe).not.toHaveBeenCalled();
  });

  it('a platform role on the user record can, and no service properties are passed', async () => {
    const instance = other();
    const factory = jest.fn((_props?: any) => instance);
    const context = caller([], { 'core.SomeService@1.0.0': factory }, ['SYSADMIN']);
    const result = await call(context, 'core.SomeService@1.0.0', 'wipe', ['all'], { mode: 'x' });
    expect(result.success).toBe(true);
    expect(instance.wipe).toHaveBeenCalledWith('all');
    expect(factory).toHaveBeenCalledWith(undefined);
  });

  it('a membership role of the same name is not a platform role', async () => {
    const instance = other();
    const context = caller(['SYSADMIN', 'SYSTEM'], { 'core.SomeService@1.0.0': () => instance });
    expect((await call(context, 'core.SomeService@1.0.0', 'wipe', ['all'])).success).toBe(false);
    expect(instance.wipe).not.toHaveBeenCalled();
  });

  it('resolves a service without a method only for a caller who may call one of its methods', async () => {
    const factory = jest.fn(() => other());
    const developer = caller(['USER', 'DEVELOPER'], { 'core.SomeService@1.0.0': factory, 'core.ReactoryWorkflowService@1.0.0': factory });
    expect((await call(developer, 'core.SomeService@1.0.0', undefined as any)).success).toBe(false);
    expect(factory).not.toHaveBeenCalled();
    expect((await call(developer, 'core.ReactoryWorkflowService@1.0.0', undefined as any)).success).toBe(true);
  });

  it('never calls inherited or private names, for administrators either', async () => {
    const context = caller([], { 'core.SomeService@1.0.0': other }, ['SYSADMIN', 'SYSTEM']);
    for (const func of ['constructor', '__proto__', 'toString', 'hasOwnProperty', '_internal', '__defineGetter__']) {
      expect((await call(context, 'core.SomeService@1.0.0', func, [])).success).toBe(false);
    }
  });

  it('this module\'s services that act on workflows, runs, tools or files are door-only, for platform roles too', () => {
    const platform = caller(['ADMIN'], {}, ['SYSADMIN', 'SYSTEM']);
    for (const [id, method] of [
      ['reactor.WorkflowProgrammeService@1.0.0', 'startChild'],
      ['reactor.WorkflowProgrammeService@1.0.0', 'childStatusLookup'],
      ['reactor.AgentContinuationService@1.0.0', 'register'],
      ['reactor.PersonaLoaderService@1.0.0', 'savePersona'],
      ['reactor.ReactorPlaywrightService@1.0.0', 'screenshot'],
      ['reactor.ReactorMacroService@1.0.0', 'executeTool'],
    ]) {
      expect(decideServiceMethodCall(id, method, platform).allowed).toBe(false);
    }
  });

  it('administrators reach the workflow, access, keychain and archive services only through the allow-list', () => {
    const admin = caller(['ADMIN', 'WORKFLOW_ADMIN'], {}, ['SYSADMIN']);
    for (const id of SVC_DOOR_ONLY_SERVICES) {
      for (const method of ['resolve', 'getSecret', 'can', 'archiveWorkflowInstances', 'saveWorkflowYaml', 'getWorkflowRunner']) {
        expect(decideServiceMethodCall(id, method, admin).allowed).toBe(false);
      }
    }
    expect(decideServiceMethodCall('core.ReactoryWorkflowService@1.0.0', 'getWorkflowInstance', admin).allowed).toBe(false);
    expect(decideServiceMethodCall('core.ReactoryWorkflowService@1.0.0', 'getWorkflowInstance', caller(['USER'])).allowed).toBe(true);
    expect(decideServiceMethodCall('core.ReactoryWorkflowService@1.0.0', 'getSystemStatus', caller(['USER', 'DEVELOPER'])).allowed).toBe(false);
    expect(decideServiceMethodCall('core.ReactoryWorkflowService@1.0.0', 'getSystemStatus', caller(['WORKFLOW_OPERATOR'])).allowed).toBe(true);
  });
});
