/**
 * mobile_open_url — open an http(s) URL in the device browser.
 *
 * Wraps the MCP tool `mobile_open_url`.
 */
import { StepExecutionContext, StepExecutionResult, ValidationResult } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/steps/interfaces/IYamlStep';
import { BaseMobileStep, MobileBaseStepConfig } from './BaseMobileStep';

export interface MobileOpenUrlStepConfig extends MobileBaseStepConfig {
  /** The URL to open — http:// or https:// only (the tool enforces this too). */
  url: string;
}

export class MobileOpenUrlStep extends BaseMobileStep {
  public readonly stepType = 'mobile_open_url';

  protected async executeStep(context: StepExecutionContext): Promise<StepExecutionResult> {
    const config = this.config as MobileOpenUrlStepConfig;
    const url = this.cleanOptional(config.url, context);
    if (!url) {
      return this.fail('mobile_open_url requires a non-empty "url".');
    }
    if (!/^https?:\/\//i.test(url)) {
      return this.fail(`mobile_open_url only accepts http:// and https:// URLs (got "${url}").`);
    }

    const device = await this.resolveDevice(config, context);

    const result = await this.callTool(context, config, 'mobile_open_url', { device, url });
    if (result.isError) {
      return this.fail(result.text || 'mobile_open_url returned an error');
    }

    return {
      success: true,
      outputs: {
        deviceId: device,
        url,
        message: this.sanitizeOutput(result.text, 1000),
      },
      metadata: { deviceId: device, url },
    };
  }

  public validateConfig(config: Record<string, any>): ValidationResult {
    const errors: string[] = [];
    if (typeof config.url !== 'string' || config.url.trim().length === 0) {
      errors.push('url is required and must be a non-empty string');
    } else {
      const url = config.url.trim();
      // A template ("${input.url}") cannot be checked until the run resolves it —
      // validateConfig runs at step creation, before template resolution. The
      // resolved URL is checked again in executeStep (mobile_open_url enforces
      // http(s) too).
      if (!url.includes('${') && !/^https?:\/\//i.test(url)) {
        errors.push('url must start with http:// or https://');
      }
    }
    return { valid: errors.length === 0, errors };
  }
}

export default MobileOpenUrlStep;
