/**
 * mobile_screenshot — capture the device screen and save it to the workflow's
 * artifact folder (REACTORY_DATA/workflows/artifacts/mobile/<instance>/).
 *
 * Wraps the MCP tool `mobile_take_screenshot`. The tool returns the image as
 * base64 (JPEG, scaled to `maxSize`); this step writes the file and returns
 * its path plus the size in KB and the screen-coordinate mapping from the
 * tool's text block (so screen coordinates can be computed from a screenshot).
 */
import fs from 'fs';
import path from 'path';
import { StepExecutionContext, StepExecutionResult, ValidationResult } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/steps/interfaces/IYamlStep';
import { BaseMobileStep, MobileBaseStepConfig } from './BaseMobileStep';

export interface MobileScreenshotStepConfig extends MobileBaseStepConfig {
  /** File-name prefix (default: the step id). */
  name?: string;
  /** Maximum width/height in pixels, keeping aspect ratio (tool default: 1024). */
  maxSize?: number;
  /** Scale factor 0–1 (ignored when maxSize is given). */
  scale?: number;
  /** Include the base64 image in the step outputs (off by default — outputs stay small). */
  includeBase64?: boolean;
}

export class MobileScreenshotStep extends BaseMobileStep {
  public readonly stepType = 'mobile_screenshot';

  protected async executeStep(context: StepExecutionContext): Promise<StepExecutionResult> {
    const config = this.config as MobileScreenshotStepConfig;
    const device = await this.resolveDevice(config, context);

    const args: Record<string, unknown> = { device };
    if (config.maxSize !== undefined) args.maxSize = Number(config.maxSize);
    if (config.scale !== undefined) args.scale = Number(config.scale);

    const result = await this.callTool(context, config, 'mobile_take_screenshot', args);
    if (result.isError) {
      return this.fail(result.text || 'mobile_take_screenshot returned an error');
    }

    const image = result.images[0];
    if (!image) {
      return this.fail(`mobile_take_screenshot returned no image. ${result.text || ''}`.trim());
    }

    const ext = image.mimeType === 'image/png' ? 'png' : 'jpg';
    const rawName = this.cleanOptional(config.name, context) || this.id || 'screenshot';
    const prefix = rawName.replace(/[^a-zA-Z0-9_-]+/g, '_');
    const filePath = path.join(this.resolveArtifactsDirectory(context), `${prefix}_${Date.now()}.${ext}`);

    const bytes = Buffer.from(image.data, 'base64');
    fs.writeFileSync(filePath, bytes);
    const sizeKb = Math.round(bytes.length / 1024);

    const text = result.text || '';
    const imageDims = /Screenshot is (\d+)x(\d+)/i.exec(text);
    const screenDims = /Screen coordinates are (\d+)x(\d+)/i.exec(text);
    const scaleMatch = /multiply its x by ([\d.]+) and y by ([\d.]+)/i.exec(text);

    return {
      success: true,
      outputs: {
        deviceId: device,
        path: filePath,
        url: this.cdnUrlFor(filePath),
        sizeKb,
        mimeType: image.mimeType,
        ...(imageDims
          ? { imageWidth: Number(imageDims[1]), imageHeight: Number(imageDims[2]) }
          : {}),
        ...(screenDims
          ? { screenWidth: Number(screenDims[1]), screenHeight: Number(screenDims[2]) }
          : {}),
        ...(scaleMatch ? { scale: Number(scaleMatch[1]) } : {}),
        text: this.sanitizeOutput(text),
        ...(config.includeBase64 ? { base64: image.data } : {}),
      },
      metadata: { deviceId: device, path: filePath, sizeKb },
    };
  }

  public validateConfig(config: Record<string, any>): ValidationResult {
    const errors: string[] = [];
    if (config.maxSize !== undefined) {
      const value = Number(config.maxSize);
      if (!Number.isFinite(value) || value <= 0) {
        errors.push('maxSize must be a positive number');
      }
    }
    if (config.scale !== undefined) {
      const value = Number(config.scale);
      if (!Number.isFinite(value) || value <= 0 || value > 1) {
        errors.push('scale must be between 0 and 1');
      }
    }
    return { valid: errors.length === 0, errors };
  }
}

export default MobileScreenshotStep;
