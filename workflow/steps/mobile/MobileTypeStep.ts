/**
 * mobile_type — type text into the focused field (optionally submit / press
 * Enter after typing).
 *
 * Wraps the MCP tool `mobile_type_keys`.
 */
import { StepExecutionContext, StepExecutionResult, ValidationResult } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/steps/interfaces/IYamlStep';
import { BaseMobileStep, MobileBaseStepConfig } from './BaseMobileStep';

export interface MobileTypeStepConfig extends MobileBaseStepConfig {
  /** Text to type (templated). */
  text: string;
  /** Submit the text as if Enter was pressed (default false). */
  submit?: boolean;
}

export class MobileTypeStep extends BaseMobileStep {
  public readonly stepType = 'mobile_type';

  protected async executeStep(context: StepExecutionContext): Promise<StepExecutionResult> {
    const config = this.config as MobileTypeStepConfig;
    const text = this.cleanOptional(config.text, context);
    if (!text) {
      return this.fail('mobile_type requires a non-empty "text".');
    }

    const device = await this.resolveDevice(config, context);
    const submit = this.booleanFromConfig(config.submit, context) === true;

    const result = await this.callTool(context, config, 'mobile_type_keys', {
      device,
      text,
      submit,
    });
    if (result.isError) {
      return this.fail(result.text || 'mobile_type_keys returned an error');
    }

    return {
      success: true,
      outputs: {
        deviceId: device,
        submit,
        message: this.sanitizeOutput(result.text, 1000),
      },
      metadata: { deviceId: device, submit, textLength: text.length },
    };
  }

  public validateConfig(config: Record<string, any>): ValidationResult {
    const errors: string[] = [];
    if (typeof config.text !== 'string' || config.text.trim().length === 0) {
      errors.push('text is required and must be a non-empty string');
    }
    return { valid: errors.length === 0, errors };
  }
}

export default MobileTypeStep;
