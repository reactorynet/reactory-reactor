/**
 * mobile_logs — collect live device logs (logcat on Android, unified log on
 * iOS) as JSON objects, one per line.
 *
 * Wraps the MCP tool `mobile_get_device_logs`. The tool only captures logs
 * emitted AFTER the call starts, so trigger the behaviour before (or during)
 * the step — e.g. `mobile_click` then `mobile_logs`.
 */
import { StepExecutionContext, StepExecutionResult, ValidationResult } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/steps/interfaces/IYamlStep';
import { BaseMobileStep, MobileBaseStepConfig } from './BaseMobileStep';

export interface MobileLogsStepConfig extends MobileBaseStepConfig {
  /** Stop after this many entries (tool default: 100, max 1000). */
  limit?: number;
  /** Filters, ANDed. key=value includes, key!=value excludes. Keys: pid, process, tag, level, subsystem, category, message. */
  filter?: string[];
}

/** Parse the JSONL text the tool returns into entries (falls back to raw lines). */
export const parseLogLines = (text: string): any[] => {
  const trimmed = String(text || '').trim();
  if (!trimmed || trimmed === 'No log entries received') return [];
  return trimmed
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { message: line };
      }
    });
};

export class MobileLogsStep extends BaseMobileStep {
  public readonly stepType = 'mobile_logs';

  protected async executeStep(context: StepExecutionContext): Promise<StepExecutionResult> {
    const config = this.config as MobileLogsStepConfig;
    const device = await this.resolveDevice(config, context);

    const args: Record<string, unknown> = { device };
    const limit = this.numberFromConfig(config.limit, context);
    if (limit !== undefined) args.limit = Math.floor(limit);
    if (Array.isArray(config.filter) && config.filter.length > 0) {
      args.filter = this.resolveValue(config.filter, context);
    }

    const result = await this.callTool(context, config, 'mobile_get_device_logs', args);
    if (result.isError) {
      return this.fail(result.text || 'mobile_get_device_logs returned an error');
    }

    const entries = parseLogLines(result.text);

    return {
      success: true,
      outputs: {
        deviceId: device,
        entries,
        count: entries.length,
        text: this.sanitizeOutput(result.text),
      },
      metadata: { deviceId: device, count: entries.length },
    };
  }

  public validateConfig(config: Record<string, any>): ValidationResult {
    const errors: string[] = [];
    if (config.limit !== undefined) {
      const value = Number(config.limit);
      if (!Number.isFinite(value) || value <= 0) {
        errors.push('limit must be a positive number');
      }
    }
    if (config.filter !== undefined && !Array.isArray(config.filter)) {
      errors.push('filter must be an array of strings');
    }
    return { valid: errors.length === 0, errors };
  }
}

export default MobileLogsStep;
