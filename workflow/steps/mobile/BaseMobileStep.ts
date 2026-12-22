/**
 * Shared plumbing for the mobile workflow steps.
 *
 * Wraps the `mobile-next/mobile-mcp` MCP server (via ./mobileMcpClient) for use
 * in deterministic YAML workflow runs. Every mobile-mcp tool takes a `device`
 * id, so the base class resolves the device once:
 *
 *   1. `config.device` (templated — e.g. "${steps.devices.outputs.deviceId}"),
 *   2. `variables.mobileDeviceId` (set by the mobile_devices step),
 *   3. otherwise: list the devices and use the only one available.
 *
 * The decision is stored on `variables.mobileDeviceId`, so a workflow can run
 * `mobile_devices` once and then omit `device` on every later step.
 */
import fs from 'fs';
import path from 'path';
import { BaseYamlStep } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/steps/base/BaseYamlStep';
import {
  StepExecutionContext,
  StepExecutionResult,
} from '@reactory/server-modules/reactory-core/workflow/YamlFlow/steps/interfaces/IYamlStep';
import { safeCDNUrl } from '@reactory/server-core/utils/url/safeUrl';
import {
  callMobileMcpTool,
  DEFAULT_MOBILE_TOOL_TIMEOUT_MS,
  MobileMcpToolResult,
  MOBILE_MCP_SERVER_ID,
} from './mobileMcpClient';

/** Config keys every mobile step understands. */
export interface MobileBaseStepConfig {
  /** MCP catalog server id (default: `mobile`). */
  serverId?: string;
  /** Device id — usually a templated output of mobile_devices. */
  device?: string;
  /** Per-call MCP timeout in milliseconds (default 120000). */
  timeoutMs?: number;
  enabled?: boolean;
}

/** The parts of a device record the steps use. */
export interface MobileDeviceInfo {
  id: string;
  name?: string;
  platform?: string;
  type?: string;
  version?: string;
  state?: string;
  model?: string;
}

export abstract class BaseMobileStep extends BaseYamlStep {
  /**
   * A templatable string value; undefined when it was not supplied or the
   * template could not be resolved (still contains `${`).
   */
  protected cleanOptional(value: any, context: StepExecutionContext): string | undefined {
    if (value === undefined || value === null) return undefined;
    const resolved = this.resolveTemplate(String(value), context);
    if (typeof resolved === 'string' && (resolved.trim() === '' || resolved.includes('${'))) {
      return undefined;
    }
    return resolved;
  }

  /** Resolve `${...}` templates inside an arbitrary args object (recursively). */
  protected resolveValue(value: any, context: StepExecutionContext): any {
    if (Array.isArray(value)) return value.map((entry) => this.resolveValue(entry, context));
    if (value !== null && typeof value === 'object') {
      const out: Record<string, any> = {};
      for (const [key, entry] of Object.entries(value as Record<string, any>)) {
        out[key] = this.resolveValue(entry, context);
      }
      return out;
    }
    return this.resolveTemplateValue(value, context);
  }

  /** A numeric config value (template-aware); undefined when absent/invalid. */
  protected numberFromConfig(value: any, context: StepExecutionContext): number | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    const resolved = this.resolveTemplateValue(value, context);
    const parsed = Number(resolved);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  /** A boolean config value (template-aware); undefined when absent. */
  protected booleanFromConfig(value: any, context: StepExecutionContext): boolean | undefined {
    if (value === undefined || value === null) return undefined;
    const resolved = this.resolveTemplateValue(value, context);
    if (typeof resolved === 'boolean') return resolved;
    const text = String(resolved).toLowerCase();
    if (text === 'true') return true;
    if (text === 'false') return false;
    return undefined;
  }

  protected getServerId(config: any, context: StepExecutionContext): string {
    return this.cleanOptional(config?.serverId, context) || MOBILE_MCP_SERVER_ID;
  }

  protected getTimeoutMs(config: any): number {
    const parsed = Number(config?.timeoutMs);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MOBILE_TOOL_TIMEOUT_MS;
  }

  /** Call one mobile-mcp tool with this step's server + timeout. */
  protected async callTool(
    context: StepExecutionContext,
    config: any,
    tool: string,
    args: Record<string, unknown> = {}
  ): Promise<MobileMcpToolResult> {
    return callMobileMcpTool(tool, args, {
      serverId: this.getServerId(config, context),
      timeoutMs: this.getTimeoutMs(config),
    });
  }

  protected fail(message: string, outputs: Record<string, any> = {}): StepExecutionResult {
    return { success: false, error: message, outputs, metadata: { failed: true } };
  }

  /** Parse the `mobile_list_available_devices` payload. */
  protected parseDevices(result: MobileMcpToolResult): MobileDeviceInfo[] {
    const body: any = result.json ?? {};
    const raw: any[] = Array.isArray(body?.devices) ? body.devices : Array.isArray(body) ? body : [];
    return raw
      .filter((d) => d && typeof d === 'object' && (d.id || d.deviceId))
      .map((d) => ({
        id: String(d.id ?? d.deviceId),
        name: d.name,
        platform: d.platform,
        type: d.type,
        version: d.version,
        state: d.state,
        model: d.model,
      }));
  }

  protected describeDevices(devices: MobileDeviceInfo[]): string {
    return devices.map((d) => `${d.name ?? 'device'} [${d.id}]`).join(', ');
  }

  protected async listDevices(config: any, context: StepExecutionContext): Promise<MobileDeviceInfo[]> {
    const result = await this.callTool(context, config, 'mobile_list_available_devices', {});
    if (result.isError) {
      throw new Error(result.text || 'mobile_list_available_devices returned an error');
    }
    return this.parseDevices(result);
  }

  /** `config.device` (templated), if a real value was supplied. */
  protected deviceFromConfig(config: any, context: StepExecutionContext): string | undefined {
    return this.cleanOptional(config?.device, context);
  }

  /** `variables.mobileDeviceId`, set by a previous mobile_devices step. */
  protected deviceFromVariables(context: StepExecutionContext): string | undefined {
    const fromVars = context.variables?.mobileDeviceId;
    if (typeof fromVars === 'string' && fromVars.trim() && !fromVars.includes('${')) {
      return fromVars.trim();
    }
    return undefined;
  }

  /**
   * The device id this step runs against, or undefined when none was supplied
   * and no variable is set. Never lists devices (use for optional/device-free
   * tools such as mobile_call).
   */
  protected optionalDevice(config: any, context: StepExecutionContext): string | undefined {
    return this.deviceFromConfig(config, context) ?? this.deviceFromVariables(context);
  }

  /**
   * Resolve the device id, or throw with an actionable message. Falls back to
   * the only available device when nothing was configured or remembered.
   */
  protected async resolveDevice(config: any, context: StepExecutionContext): Promise<string> {
    const explicit = this.optionalDevice(config, context);
    if (explicit) return explicit;

    const devices = await this.listDevices(config, context);
    if (devices.length === 1) {
      context.variables.mobileDeviceId = devices[0].id;
      return devices[0].id;
    }
    if (devices.length === 0) {
      throw new Error(
        'No mobile device, simulator or emulator is available. Connect a device or boot a simulator/emulator, then run this step again.'
      );
    }
    throw new Error(
      `Multiple mobile devices are available (${this.describeDevices(devices)}). ` +
        'Set "device" on the step or run the mobile_devices step to select one.'
    );
  }

  /** REACTORY_DATA/workflows/artifacts/mobile/<workflow instance>/ */
  protected resolveArtifactsDirectory(context: StepExecutionContext): string {
    const dataRoot = process.env.REACTORY_DATA || process.env.APP_DATA_ROOT || '/tmp';
    const instanceId = (context.workflow as any)?.instanceId || 'default';
    const dir = path.join(dataRoot, 'workflows', 'artifacts', 'mobile', instanceId);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** A safe CDN URL when the file sits under the data root, else undefined. */
  protected cdnUrlFor(filePath: string): string | undefined {
    const dataRoot = process.env.REACTORY_DATA || process.env.APP_DATA_ROOT || '/tmp';
    if (filePath.startsWith(dataRoot)) {
      return safeCDNUrl(path.relative(dataRoot, filePath));
    }
    return undefined;
  }

  /** Keep workflow outputs small enough for durable instance persistence. */
  protected sanitizeOutput(value: any, maxChars = 6000): any {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') {
      return value.length > maxChars ? value.substring(0, maxChars) + '... [truncated]' : value;
    }
    if (typeof value === 'object') {
      try {
        const json = JSON.stringify(value);
        if (json.length > maxChars) {
          return {
            _warning: `Payload truncated from ${json.length} characters`,
            preview: json.substring(0, maxChars) + '...',
          };
        }
      } catch {
        return String(value);
      }
    }
    return value;
  }
}

export default BaseMobileStep;
