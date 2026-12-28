/**
 * mobile_click — tap on the device screen, on an element by `ref` (from
 * mobile_elements) or at `x`,`y` screen coordinates.
 *
 * Wraps three mobile-mcp tools via the `action` discriminator:
 *   action: tap        (default) → mobile_click_on_screen_at_coordinates
 *   action: double_tap           → mobile_double_tap_on_screen
 *   action: long_press           → mobile_long_press_on_screen_at_coordinates
 *
 * Example YAML:
 *   - id: snap
 *     type: mobile_elements
 *   - id: tap
 *     type: mobile_click
 *     config:
 *       ref: "${steps.snap.outputs.elements.0.ref}"
 */
import { StepExecutionContext, StepExecutionResult, ValidationResult } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/steps/interfaces/IYamlStep';
import { BaseMobileStep, MobileBaseStepConfig } from './BaseMobileStep';

export interface MobileClickStepConfig extends MobileBaseStepConfig {
  /** Element ref from mobile_elements (e.g. "@e5"). Takes precedence over x/y. */
  ref?: string;
  /** Screen x coordinate in pixels (required unless ref is given). */
  x?: number;
  /** Screen y coordinate in pixels (required unless ref is given). */
  y?: number;
  /** tap (default) | double_tap | long_press */
  action?: 'tap' | 'double_tap' | 'long_press';
  /** long_press only: hold duration in ms (tool default 500). */
  duration?: number;
}

const ACTION_TO_TOOL: Record<string, string> = {
  tap: 'mobile_click_on_screen_at_coordinates',
  double_tap: 'mobile_double_tap_on_screen',
  long_press: 'mobile_long_press_on_screen_at_coordinates',
};

export class MobileClickStep extends BaseMobileStep {
  public readonly stepType = 'mobile_click';

  protected async executeStep(context: StepExecutionContext): Promise<StepExecutionResult> {
    const config = this.config as MobileClickStepConfig;
    const action = this.cleanOptional(config.action, context) || 'tap';
    const tool = ACTION_TO_TOOL[action];
    if (!tool) {
      return this.fail(`Unknown click action "${action}". Use one of: tap, double_tap, long_press.`);
    }

    const device = await this.resolveDevice(config, context);
    const ref = this.cleanOptional(config.ref, context);
    const x = this.numberFromConfig(config.x, context);
    const y = this.numberFromConfig(config.y, context);

    if (!ref && (x === undefined || y === undefined)) {
      return this.fail('mobile_click requires either "ref" or both "x" and "y".');
    }

    const args: Record<string, unknown> = { device };
    if (ref) args.ref = ref;
    if (x !== undefined) args.x = x;
    if (y !== undefined) args.y = y;
    if (action === 'long_press') {
      const duration = this.numberFromConfig(config.duration, context);
      if (duration !== undefined) args.duration = duration;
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
        ...(ref ? { ref } : {}),
        ...(x !== undefined ? { x } : {}),
        ...(y !== undefined ? { y } : {}),
        message: this.sanitizeOutput(result.text, 1000),
      },
      metadata: { deviceId: device, action, ref, x, y },
    };
  }

  public validateConfig(config: Record<string, any>): ValidationResult {
    const errors: string[] = [];
    const hasRef = typeof config.ref === 'string' && config.ref.trim().length > 0;
    const hasCoords = config.x !== undefined && config.y !== undefined;
    if (!hasRef && !hasCoords) {
      errors.push('either ref or both x and y must be provided');
    }
    if (config.action !== undefined && !Object.keys(ACTION_TO_TOOL).includes(String(config.action))) {
      errors.push('action must be one of: tap, double_tap, long_press');
    }
    return { valid: errors.length === 0, errors };
  }
}

export default MobileClickStep;
