/**
 * mobile_launch_app — launch an app on the device by package name (Android) or
 * bundle id (iOS).
 *
 * Wraps the MCP tool `mobile_launch_app`.
 */
import { StepExecutionContext, StepExecutionResult, ValidationResult } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/steps/interfaces/IYamlStep';
import { BaseMobileStep, MobileBaseStepConfig } from './BaseMobileStep';

export interface MobileLaunchAppStepConfig extends MobileBaseStepConfig {
  /** Package name (Android) or bundle id (iOS). */
  packageName: string;
  /** Optional BCP 47 locale tags, e.g. "fr-FR,en-GB". */
  locale?: string;
  /** Launch arguments (Xcode args on iOS; key=value intent extras on Android). */
  arguments?: string[];
  /** iOS only: environment variables for the app process. */
  environment?: Record<string, string>;
}

export class MobileLaunchAppStep extends BaseMobileStep {
  public readonly stepType = 'mobile_launch_app';

  protected async executeStep(context: StepExecutionContext): Promise<StepExecutionResult> {
    const config = this.config as MobileLaunchAppStepConfig;
    const packageName = this.cleanOptional(config.packageName, context);
    if (!packageName) {
      return this.fail('mobile_launch_app requires a non-empty "packageName".');
    }

    const device = await this.resolveDevice(config, context);

    const args: Record<string, unknown> = { device, packageName };
    const locale = this.cleanOptional(config.locale, context);
    if (locale) args.locale = locale;
    if (Array.isArray(config.arguments) && config.arguments.length > 0) {
      args.arguments = this.resolveValue(config.arguments, context);
    }
    if (config.environment && typeof config.environment === 'object') {
      args.environment = this.resolveValue(config.environment, context);
    }

    const result = await this.callTool(context, config, 'mobile_launch_app', args);
    if (result.isError) {
      return this.fail(result.text || 'mobile_launch_app returned an error');
    }

    return {
      success: true,
      outputs: {
        deviceId: device,
        packageName,
        message: this.sanitizeOutput(result.text, 1000),
      },
      metadata: { deviceId: device, packageName },
    };
  }

  public validateConfig(config: Record<string, any>): ValidationResult {
    const errors: string[] = [];
    if (typeof config.packageName !== 'string' || config.packageName.trim().length === 0) {
      errors.push('packageName is required and must be a non-empty string');
    }
    return { valid: errors.length === 0, errors };
  }
}

export default MobileLaunchAppStep;
