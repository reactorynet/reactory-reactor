/**
 * mobile_record — start or stop a screen recording of the device.
 *
 * Wraps the MCP tools `mobile_start_screen_recording` /
 * `mobile_stop_screen_recording`. The recording runs in the mobile-mcp server
 * process between calls, which is why the steps share one connection.
 *
 * Example YAML:
 *   - id: recStart
 *     type: mobile_record
 *     config: { action: start, timeLimit: 30 }
 *   ... steps that exercise the flow ...
 *   - id: recStop
 *     type: mobile_record
 *     config: { action: stop }
 */
import { StepExecutionContext, StepExecutionResult, ValidationResult } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/steps/interfaces/IYamlStep';
import { BaseMobileStep, MobileBaseStepConfig } from './BaseMobileStep';

export interface MobileRecordStepConfig extends MobileBaseStepConfig {
  action: 'start' | 'stop';
  /** start only: file path to save the .mp4 to (tool-managed when omitted). */
  output?: string;
  /** start only: maximum duration in seconds. */
  timeLimit?: number;
}

export class MobileRecordStep extends BaseMobileStep {
  public readonly stepType = 'mobile_record';

  protected async executeStep(context: StepExecutionContext): Promise<StepExecutionResult> {
    const config = this.config as MobileRecordStepConfig;
    const action = this.cleanOptional(config.action, context) || 'start';
    if (action !== 'start' && action !== 'stop') {
      return this.fail(`Unknown recording action "${action}". Use one of: start, stop.`);
    }

    const device = await this.resolveDevice(config, context);

    let tool: string;
    const args: Record<string, unknown> = { device };

    if (action === 'start') {
      tool = 'mobile_start_screen_recording';
      const output = this.cleanOptional(config.output, context);
      if (output) args.output = output;
      const timeLimit = this.numberFromConfig(config.timeLimit, context);
      if (timeLimit !== undefined) args.timeLimit = timeLimit;
    } else {
      tool = 'mobile_stop_screen_recording';
    }

    const result = await this.callTool(context, config, tool, args);
    if (result.isError) {
      return this.fail(result.text || `${tool} returned an error`);
    }

    return {
      success: true,
      outputs: {
        deviceId: device,
        action,
        message: this.sanitizeOutput(result.text, 2000),
      },
      metadata: { deviceId: device, action },
    };
  }

  public validateConfig(config: Record<string, any>): ValidationResult {
    const errors: string[] = [];
    if (!config.action || !['start', 'stop'].includes(String(config.action))) {
      errors.push('action is required and must be one of: start, stop');
    }
    if (config.timeLimit !== undefined) {
      const value = Number(config.timeLimit);
      if (!Number.isFinite(value) || value <= 0) {
        errors.push('timeLimit must be a positive number');
      }
    }
    return { valid: errors.length === 0, errors };
  }
}

export default MobileRecordStep;
