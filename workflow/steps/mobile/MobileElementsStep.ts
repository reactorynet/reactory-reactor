/**
 * mobile_elements — read the screen of a device: list the on-screen elements
 * (accessibility tree) with their `ref`, text/label and coordinates.
 *
 * Wraps the MCP tool `mobile_list_elements_on_screen`. With `format: json`
 * (the default) the elements are parsed into an array the next step can use —
 * e.g. a tap by ref:
 *
 *   - id: snap
 *     type: mobile_elements
 *   - id: tap
 *     type: mobile_click
 *     config:
 *       ref: "${steps.snap.outputs.elements.0.ref}"
 *
 * `format: text` returns the compact one-line-per-element rendering instead.
 */
import { StepExecutionContext, StepExecutionResult, ValidationResult } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/steps/interfaces/IYamlStep';
import { BaseMobileStep, MobileBaseStepConfig } from './BaseMobileStep';

export interface MobileElementsStepConfig extends MobileBaseStepConfig {
  /** `json` (default) parses the element array; `text` returns the compact text. */
  format?: 'json' | 'text';
  /** Cap the number of elements returned in `elements` (default 150, max 500). */
  maxElements?: number;
}

interface MobileElement {
  ref?: string;
  type?: string;
  text?: string;
  label?: string;
  name?: string;
  value?: string;
  identifier?: string;
  coordinates?: { x: number; y: number; width: number; height: number };
  [key: string]: unknown;
}

const DEFAULT_MAX_ELEMENTS = 150;
const HARD_MAX_ELEMENTS = 500;

/** Pull the JSON array out of "Found these elements on screen: [...]". */
export const parseElementsText = (text: string): MobileElement[] => {
  const start = String(text || '').indexOf('[');
  if (start < 0) return [];
  try {
    const parsed = JSON.parse(text.slice(start));
    return Array.isArray(parsed) ? (parsed as MobileElement[]) : [];
  } catch {
    return [];
  }
};

export class MobileElementsStep extends BaseMobileStep {
  public readonly stepType = 'mobile_elements';

  protected async executeStep(context: StepExecutionContext): Promise<StepExecutionResult> {
    const config = this.config as MobileElementsStepConfig;
    const device = await this.resolveDevice(config, context);
    const format: 'json' | 'text' = config.format === 'text' ? 'text' : 'json';
    const requestedMax = Number(config.maxElements);
    const maxElements =
      Number.isFinite(requestedMax) && requestedMax > 0
        ? Math.min(Math.floor(requestedMax), HARD_MAX_ELEMENTS)
        : DEFAULT_MAX_ELEMENTS;

    const result = await this.callTool(context, config, 'mobile_list_elements_on_screen', {
      device,
      format,
    });
    if (result.isError) {
      return this.fail(result.text || 'mobile_list_elements_on_screen returned an error');
    }

    const all = format === 'json' ? parseElementsText(result.text) : [];
    const elements = all.slice(0, maxElements);

    return {
      success: true,
      outputs: {
        deviceId: device,
        elements,
        count: all.length,
        returned: elements.length,
        ...(elements.length > 0 && elements[0].ref ? { firstRef: elements[0].ref } : {}),
        text: this.sanitizeOutput(result.text),
      },
      metadata: {
        deviceId: device,
        format,
        count: all.length,
        truncated: all.length > elements.length,
      },
    };
  }

  public validateConfig(config: Record<string, any>): ValidationResult {
    const errors: string[] = [];
    if (config.format !== undefined && !['json', 'text'].includes(String(config.format))) {
      errors.push('format must be one of: json, text');
    }
    if (config.maxElements !== undefined) {
      const value = Number(config.maxElements);
      if (!Number.isFinite(value) || value <= 0) {
        errors.push('maxElements must be a positive number');
      }
    }
    return { valid: errors.length === 0, errors };
  }
}

export default MobileElementsStep;
