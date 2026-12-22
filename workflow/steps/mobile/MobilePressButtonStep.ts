/**
 * mobile_press_button — press a hardware/navigation button on the device.
 *
 * Wraps the MCP tool `mobile_press_button`. Android: HOME, BACK, VOLUME_UP,
 * VOLUME_DOWN, ENTER, BACKSPACE, APP_SWITCH, POWER, DPAD_*; iOS: HOME,
 * VOLUME_UP, VOLUME_DOWN, ENTER, LOCK.
 */
import { StepExecutionContext, StepExecutionResult, ValidationResult } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/steps/interfaces/IYamlStep';
import { BaseMobileStep, MobileBaseStepConfig } from './BaseMobileStep';

export interface MobilePressButtonStepConfig extends MobileBaseStepConfig {
  /** Button name, upper case (e.g. HOME, BACK, ENTER). */
  button: string;
}

export class MobilePressButtonStep extends BaseMobileStep {
  public readonly stepType = 'mobile_press_button';

  protected async executeStep(context: StepExecutionContext): Promise<StepExecutionResult> {
    const config = this.config as MobilePressButtonStepConfig;
    const button = this.cleanOptional(config.button, context);
    if (!button) {
      return this.fail('mobile_press_button requires a non-empty "button".');
    }

    const device = await this.resolveDevice(config, context);

    const result = await this.callTool(context, config, 'mobile_press_button', {
      device,
      button: button.toUpperCase(),
    });
    if (result.isError) {
      return this.fail(result.text || 'mobile_press_button returned an error');
    }

    return {
      success: true,
      outputs: {
        deviceId: device,
        button: button.toUpperCase(),
        message: this.sanitizeOutput(result.text, 1000),
      },
      metadata: { deviceId: device, button },
    };
  }

  public validateConfig(config: Record<string, any>): ValidationResult {
    const errors: string[] = [];
    if (typeof config.button !== 'string' || config.button.trim().length === 0) {
      errors.push('button is required and must be a non-empty string');
    }
    return { valid: errors.length === 0, errors };
  }
}

export default MobilePressButtonStep;
