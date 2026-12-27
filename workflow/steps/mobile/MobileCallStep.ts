/**
 * mobile_call — generic escape hatch: call any mobile-mcp tool by its MCP name.
 *
 * Use for the tools that do not have a dedicated step (swipe, drag, install an
 * app, list crashes, set orientation, clipboard, batch commands, …). The
 * dedicated steps are preferred where one exists — they resolve the device,
 * save artifacts, and shape the outputs.
 *
 * Example YAML:
 *   - id: swipe
 *     type: mobile_call
 *     config:
 *       tool: mobile_swipe_on_screen
 *       args:
 *         direction: up
 */
import { StepExecutionContext, StepExecutionResult, ValidationResult } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/steps/interfaces/IYamlStep';
import { BaseMobileStep, MobileBaseStepConfig } from './BaseMobileStep';

export interface MobileCallStepConfig extends MobileBaseStepConfig {
  /** The mobile-mcp tool name, e.g. "mobile_swipe_on_screen". */
  tool: string;
  /** The tool arguments (templated). `device` is filled from config/variables when omitted. */
  args?: Record<string, unknown>;
}

export class MobileCallStep extends BaseMobileStep {
  public readonly stepType = 'mobile_call';

  protected async executeStep(context: StepExecutionContext): Promise<StepExecutionResult> {
    const config = this.config as MobileCallStepConfig;
    const tool = this.cleanOptional(config.tool, context);
    if (!tool) {
      return this.fail('mobile_call requires a "tool" name.');
    }
    if (!/^mobile_[a-z0-9_]+$/.test(tool)) {
      return this.fail(`mobile_call tool must be a mobile_* MCP tool name (got "${tool}").`);
    }

    const args = (config.args && typeof config.args === 'object'
      ? this.resolveValue(config.args, context)
      : {}) as Record<string, unknown>;

    if (args.device === undefined) {
      const device = this.optionalDevice(config, context) ?? (await this.resolveDevice(config, context));
      args.device = device;
    }

    const result = await this.callTool(context, config, tool, args);
    if (result.isError) {
      return this.fail(result.text || `${tool} returned an error`, { tool });
    }

    return {
      success: true,
      outputs: {
        tool,
        text: this.sanitizeOutput(result.text),
        ...(result.json !== undefined ? { json: result.json } : {}),
        imageCount: result.images.length,
      },
      metadata: { tool, imageCount: result.images.length },
    };
  }

  public validateConfig(config: Record<string, any>): ValidationResult {
    const errors: string[] = [];
    if (typeof config.tool !== 'string' || !/^mobile_[a-z0-9_]+$/.test(config.tool.trim())) {
      errors.push('tool is required and must be a mobile_* MCP tool name');
    }
    if (config.args !== undefined && (config.args === null || typeof config.args !== 'object' || Array.isArray(config.args))) {
      errors.push('args must be an object');
    }
    return { valid: errors.length === 0, errors };
  }
}

export default MobileCallStep;
