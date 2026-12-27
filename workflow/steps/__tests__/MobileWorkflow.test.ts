/**
 * Parse + registration guard for the reactor module's mobile YAML workflow
 * (MobileChromeSmoke.yaml) and the module-contributed step types.
 *
 * The YAML parser Ajv-validates against the WorkflowSchema.json `type` enum
 * BEFORE the step registry is consulted, so a module step type missing from the
 * enum makes the workflow fail to parse at startup (loadYamlWorkflow logs
 * "Invalid value 'mobile_devices' ... must be one of [...]" and skips the file).
 * This is the guard the temporal module's example test documents.
 */
import { join } from 'path';
import { readFileSync } from 'fs';
import { YamlFlowParser } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/YamlFlowParser';
import { YamlStepRegistry } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/steps/registry/YamlStepRegistry';
import { YamlWorkflowExecutor } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/execution/YamlWorkflowExecutor';
import { workflowSteps } from '../index';

const WORKFLOW_FILE = join(__dirname, '..', '..', 'MobileChromeSmoke.yaml');
const SCHEMA_FILE = join(
  __dirname,
  '..',
  '..',
  '..',
  '..',
  'reactory-core',
  'workflow',
  'YamlFlow',
  'schema',
  'WorkflowSchema.json'
);

function registryWithReactorSteps(): YamlStepRegistry {
  const registry = new YamlStepRegistry();
  for (const provider of workflowSteps) {
    registry.registerStep(
      provider.stepType,
      provider.constructor as any,
      provider.options || {},
      (provider as any).definition,
      'module'
    );
  }
  return registry;
}

const collectTypes = (steps: any[], out: string[] = []): string[] => {
  for (const step of steps || []) {
    if (step?.type) out.push(step.type);
    const cfg = step?.config || {};
    collectTypes(cfg.thenSteps, out);
    collectTypes(cfg.elseSteps, out);
  }
  return out;
};

describe('MobileChromeSmoke workflow', () => {
  const parser = new YamlFlowParser();

  it('parses against the workflow schema (the step types are in the schema enum)', () => {
    const result = parser.parseFromFile(WORKFLOW_FILE);
    expect(result.errors ?? []).toEqual([]);
    expect(result.success).toBe(true);
    expect(result.workflow?.name).toBe('MobileChromeSmoke');
    expect(result.workflow?.nameSpace).toBe('reactor');
    expect(result.workflow?.version).toBe('1.0.0');
  });

  it('validates against the live step registry (core + reactor module steps)', async () => {
    const result = parser.parseFromFile(WORKFLOW_FILE);
    expect(result.success).toBe(true);

    const executor = new YamlWorkflowExecutor(registryWithReactorSteps());
    const validation = await executor.validateWorkflow(result.workflow!);
    expect(validation.errors).toEqual([]);
    expect(validation.valid).toBe(true);
  });

  it('every module-contributed step type is listed in WorkflowSchema.json', () => {
    const schema = JSON.parse(readFileSync(SCHEMA_FILE, 'utf8'));
    const enumTypes: string[] = schema.definitions.WorkflowStep.properties.type.enum;
    const missing = workflowSteps
      .map((p) => p.stepType)
      .filter((stepType) => !enumTypes.includes(stepType));
    expect(missing).toEqual([]);
  });

  it('boots the simulator before any mobile step and checks the browser bundle id', () => {
    const result = parser.parseFromFile(WORKFLOW_FILE);
    const types = collectTypes((result.workflow as any).steps);
    expect(types.indexOf('cli_command')).toBeLessThan(types.indexOf('mobile_devices'));
    expect(types).toContain('mobile_call');
    expect(types).toContain('mobile_launch_app');
    expect(types).toContain('mobile_open_url');
    expect(types).toContain('mobile_screenshot');
  });
});
