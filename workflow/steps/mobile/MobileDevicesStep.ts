/**
 * mobile_devices — list the available Android/iOS devices (simulators,
 * emulators, real devices) and select the one the run works against.
 *
 * Wraps the MCP tool `mobile_list_available_devices`. When exactly one device
 * matches it is selected and stored on `variables.mobileDeviceId` (so later
 * mobile_* steps can omit `device`); with several devices, pass `device` (id or
 * name) or a `platform`/`deviceType` filter to narrow the list.
 *
 * Example YAML:
 *   - id: devices
 *     type: mobile_devices
 *     config:
 *       platform: ios
 *   - id: shot
 *     type: mobile_screenshot
 *     config:
 *       device: "${steps.devices.outputs.deviceId}"
 */
import { StepExecutionContext, StepExecutionResult, ValidationResult } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/steps/interfaces/IYamlStep';
import { BaseMobileStep, MobileBaseStepConfig, MobileDeviceInfo } from './BaseMobileStep';

export interface MobileDevicesStepConfig extends MobileBaseStepConfig {
  /** Only list devices of this platform. */
  platform?: 'ios' | 'android';
  /** Only list devices of this kind. */
  deviceType?: 'real' | 'simulator' | 'emulator';
  /** Device id or name to select from the list (templated). */
  device?: string;
}

export class MobileDevicesStep extends BaseMobileStep {
  public readonly stepType = 'mobile_devices';

  protected async executeStep(context: StepExecutionContext): Promise<StepExecutionResult> {
    const config = this.config as MobileDevicesStepConfig;
    const platform = this.cleanOptional(config.platform, context);
    const deviceType = this.cleanOptional(config.deviceType, context);

    const result = await this.callTool(context, config, 'mobile_list_available_devices', {});
    if (result.isError) {
      return this.fail(result.text || 'mobile_list_available_devices returned an error');
    }

    let devices = this.parseDevices(result);
    if (platform) {
      devices = devices.filter((d) => (d.platform || '').toLowerCase() === platform.toLowerCase());
    }
    if (deviceType) {
      devices = devices.filter((d) => (d.type || '').toLowerCase() === deviceType.toLowerCase());
    }

    const requested = this.cleanOptional(config.device, context);
    let selected: MobileDeviceInfo | undefined;

    if (requested) {
      selected =
        devices.find((d) => d.id === requested) ??
        devices.find((d) => (d.name || '').toLowerCase() === requested.toLowerCase());
      if (!selected) {
        return this.fail(
          `Device "${requested}" is not available. Available: ${this.describeDevices(devices) || '(none)'}.`
        );
      }
    } else if (devices.length === 1) {
      selected = devices[0];
    }

    if (selected) {
      context.variables.mobileDeviceId = selected.id;
    }

    return {
      success: true,
      outputs: {
        devices,
        count: devices.length,
        ...(selected
          ? {
              deviceId: selected.id,
              deviceName: selected.name,
              platform: selected.platform,
              deviceType: selected.type,
            }
          : {}),
      },
      metadata: {
        count: devices.length,
        selectedDeviceId: selected?.id,
      },
    };
  }

  public validateConfig(config: Record<string, any>): ValidationResult {
    const errors: string[] = [];
    if (config.platform !== undefined && !['ios', 'android'].includes(String(config.platform))) {
      errors.push('platform must be one of: ios, android');
    }
    if (
      config.deviceType !== undefined &&
      !['real', 'simulator', 'emulator'].includes(String(config.deviceType))
    ) {
      errors.push('deviceType must be one of: real, simulator, emulator');
    }
    return { valid: errors.length === 0, errors };
  }
}

export default MobileDevicesStep;
