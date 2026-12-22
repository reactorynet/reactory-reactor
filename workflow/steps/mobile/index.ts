/**
 * Mobile device workflow steps (Android + iOS via the mobile-mcp MCP server).
 *
 * These steps wrap the `mobile-next/mobile-mcp` MCP tools for deterministic
 * YAML workflow runs — screenshots, screen elements, taps, typing, launches,
 * logs and screen recordings, with a generic `mobile_call` escape hatch for
 * the rest of the tool surface.
 *
 * They talk to the `mobile` MCP server resolved from the MCP catalog
 * (~/.reactor/mcp.json, or the operator available.yaml) — no custom macros are
 * required to drive a device from a workflow.
 */
import Reactory from '@reactorynet/reactory-core';
import { IWorkflowStepDesignerDefinition } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/types/StepDesignerDefinition';
import { MobileDevicesStep } from './MobileDevicesStep';
import { MobileElementsStep } from './MobileElementsStep';
import { MobileScreenshotStep } from './MobileScreenshotStep';
import { MobileClickStep } from './MobileClickStep';
import { MobileTypeStep } from './MobileTypeStep';
import { MobilePressButtonStep } from './MobilePressButtonStep';
import { MobileLaunchAppStep } from './MobileLaunchAppStep';
import { MobileOpenUrlStep } from './MobileOpenUrlStep';
import { MobileLogsStep } from './MobileLogsStep';
import { MobileRecordStep } from './MobileRecordStep';
import { MobileCallStep } from './MobileCallStep';

export {
  BaseMobileStep,
  type MobileBaseStepConfig,
  type MobileDeviceInfo,
} from './BaseMobileStep';
export { MobileDevicesStep, type MobileDevicesStepConfig } from './MobileDevicesStep';
export { MobileElementsStep, type MobileElementsStepConfig, parseElementsText } from './MobileElementsStep';
export { MobileScreenshotStep, type MobileScreenshotStepConfig } from './MobileScreenshotStep';
export { MobileClickStep, type MobileClickStepConfig } from './MobileClickStep';
export { MobileTypeStep, type MobileTypeStepConfig } from './MobileTypeStep';
export { MobilePressButtonStep, type MobilePressButtonStepConfig } from './MobilePressButtonStep';
export { MobileLaunchAppStep, type MobileLaunchAppStepConfig } from './MobileLaunchAppStep';
export { MobileOpenUrlStep, type MobileOpenUrlStepConfig } from './MobileOpenUrlStep';
export { MobileLogsStep, type MobileLogsStepConfig, parseLogLines } from './MobileLogsStep';
export { MobileRecordStep, type MobileRecordStepConfig } from './MobileRecordStep';
export { MobileCallStep, type MobileCallStepConfig } from './MobileCallStep';

interface ReactorStepProvider extends Reactory.Workflow.IWorkflowStepProvider {
  definition?: IWorkflowStepDesignerDefinition;
}

// ── Designer definitions for Visual Workflow Designer ─────────────────────

const CONTROL_INPUT = { name: 'previous', type: 'control_input', dataType: 'any', description: 'Previous step in workflow' };
const CONTROL_OUTPUT = { name: 'next', type: 'control_output', dataType: 'any', description: 'Next step in workflow' };

const DEVICE_PROPERTY = {
  type: 'string',
  title: 'Device Id',
  description: 'Device id (e.g. "${steps.devices.outputs.deviceId}"). Falls back to variables.mobileDeviceId, then to the only available device.',
};

const TIMEOUT_PROPERTY = {
  type: 'number',
  title: 'Timeout (ms)',
  description: 'Per-call MCP timeout in milliseconds (default 120000 — the first simulator call installs its agent).',
  default: 120000,
};

const designer = (opts: {
  id: string;
  name: string;
  description: string;
  icon: string;
  color: string;
  properties: Record<string, any>;
  required?: string[];
  defaults?: Record<string, any>;
  outputs?: Array<{ name: string; dataType?: string; description: string }>;
  tags?: string[];
}): IWorkflowStepDesignerDefinition => ({
  id: opts.id,
  name: opts.name,
  category: 'integration',
  description: opts.description,
  icon: opts.icon,
  color: opts.color,
  inputPorts: [CONTROL_INPUT],
  outputPorts: [
    CONTROL_OUTPUT,
    ...(opts.outputs ?? []).map((o) => ({
      name: o.name,
      type: 'output',
      dataType: o.dataType ?? 'any',
      description: o.description,
    })),
  ],
  propertySchema: {
    type: 'object',
    properties: opts.properties,
    ...(opts.required && opts.required.length ? { required: opts.required } : {}),
  },
  defaultProperties: opts.defaults ?? {},
  tags: ['mobile', 'android', 'ios', ...(opts.tags ?? [])],
});

export const mobileDevicesDesigner = designer({
  id: 'mobile_devices',
  name: 'Mobile Devices',
  description: 'List connected Android/iOS devices, simulators and emulators and select the device for the run',
  icon: 'devices',
  color: '#0d47a1',
  properties: {
    platform: { type: 'string', title: 'Platform', enum: ['ios', 'android'] },
    deviceType: { type: 'string', title: 'Device Type', enum: ['real', 'simulator', 'emulator'] },
    device: { type: 'string', title: 'Device', description: 'Device id or name to select from the list' },
    timeoutMs: TIMEOUT_PROPERTY,
  },
  outputs: [
    { name: 'devices', dataType: 'array', description: 'Available devices ({ id, name, platform, type, state })' },
    { name: 'deviceId', dataType: 'string', description: 'Selected device id (also stored on variables.mobileDeviceId)' },
  ],
  tags: ['devices', 'list'],
});

export const mobileElementsDesigner = designer({
  id: 'mobile_elements',
  name: 'Mobile Elements',
  description: 'List the on-screen elements (accessibility tree) with refs, labels and coordinates',
  icon: 'touch_app',
  color: '#1565c0',
  properties: {
    device: DEVICE_PROPERTY,
    format: { type: 'string', title: 'Format', enum: ['json', 'text'], default: 'json' },
    maxElements: { type: 'number', title: 'Max Elements', default: 150 },
    timeoutMs: TIMEOUT_PROPERTY,
  },
  defaults: { format: 'json', maxElements: 150 },
  outputs: [
    { name: 'elements', dataType: 'array', description: 'Elements ({ ref, type, text, label, coordinates })' },
    { name: 'count', dataType: 'number', description: 'Number of elements on screen' },
    { name: 'firstRef', dataType: 'string', description: 'ref of the first element' },
  ],
  tags: ['elements', 'inspect', 'accessibility'],
});

export const mobileScreenshotDesigner = designer({
  id: 'mobile_screenshot',
  name: 'Mobile Screenshot',
  description: 'Capture the device screen into the workflow artifacts folder',
  icon: 'photo_camera',
  color: '#c2185b',
  properties: {
    device: DEVICE_PROPERTY,
    name: { type: 'string', title: 'Image Name', default: 'screenshot' },
    maxSize: { type: 'number', title: 'Max Size (px)', default: 1024 },
    scale: { type: 'number', title: 'Scale (0-1)' },
    includeBase64: { type: 'boolean', title: 'Include base64', default: false },
    timeoutMs: TIMEOUT_PROPERTY,
  },
  defaults: { name: 'screenshot', includeBase64: false },
  outputs: [
    { name: 'path', dataType: 'string', description: 'File path of the captured image' },
    { name: 'url', dataType: 'string', description: 'Safe CDN URL of the image' },
    { name: 'sizeKb', dataType: 'number', description: 'File size in KB' },
    { name: 'screenWidth', dataType: 'number', description: 'Screen width reported by the tool' },
  ],
  tags: ['screenshot', 'capture'],
});

export const mobileClickDesigner = designer({
  id: 'mobile_click',
  name: 'Mobile Click',
  description: 'Tap an element by ref from mobile_elements, or at x/y screen coordinates (tap, double tap, long press)',
  icon: 'ads_click',
  color: '#e65100',
  properties: {
    device: DEVICE_PROPERTY,
    action: { type: 'string', title: 'Action', enum: ['tap', 'double_tap', 'long_press'], default: 'tap' },
    ref: { type: 'string', title: 'Element Ref', description: 'Element ref from mobile_elements (e.g. "@e5"). Takes precedence over x/y.' },
    x: { type: 'number', title: 'X' },
    y: { type: 'number', title: 'Y' },
    duration: { type: 'number', title: 'Long-press Duration (ms)', default: 500 },
    timeoutMs: TIMEOUT_PROPERTY,
  },
  defaults: { action: 'tap' },
  outputs: [
    { name: 'action', dataType: 'string', description: 'The tap action performed' },
    { name: 'message', dataType: 'string', description: 'Tool message' },
  ],
  tags: ['click', 'tap', 'action'],
});

export const mobileTypeDesigner = designer({
  id: 'mobile_type',
  name: 'Mobile Type',
  description: 'Type text into the focused field, optionally submit (Enter)',
  icon: 'keyboard',
  color: '#6a1b9a',
  properties: {
    device: DEVICE_PROPERTY,
    text: { type: 'string', title: 'Text', description: 'Text to type (supports ${variable})' },
    submit: { type: 'boolean', title: 'Submit', default: false },
    timeoutMs: TIMEOUT_PROPERTY,
  },
  required: ['text'],
  defaults: { submit: false },
  outputs: [{ name: 'message', dataType: 'string', description: 'Tool message' }],
  tags: ['type', 'input', 'action'],
});

export const mobilePressButtonDesigner = designer({
  id: 'mobile_press_button',
  name: 'Mobile Press Button',
  description: 'Press a device button: HOME, BACK, ENTER, VOLUME_UP/DOWN, LOCK, APP_SWITCH, POWER …',
  icon: 'radio_button_unchecked',
  color: '#00838f',
  properties: {
    device: DEVICE_PROPERTY,
    button: { type: 'string', title: 'Button', description: 'Button name, upper case (e.g. HOME, BACK, ENTER)' },
    timeoutMs: TIMEOUT_PROPERTY,
  },
  required: ['button'],
  outputs: [
    { name: 'button', dataType: 'string', description: 'The button pressed' },
    { name: 'message', dataType: 'string', description: 'Tool message' },
  ],
  tags: ['button', 'navigation', 'action'],
});

export const mobileLaunchAppDesigner = designer({
  id: 'mobile_launch_app',
  name: 'Mobile Launch App',
  description: 'Launch an app by package name (Android) or bundle id (iOS)',
  icon: 'rocket_launch',
  color: '#2e7d32',
  properties: {
    device: DEVICE_PROPERTY,
    packageName: { type: 'string', title: 'Package / Bundle Id', description: 'e.g. com.example.app' },
    locale: { type: 'string', title: 'Locale', description: 'Comma-separated BCP 47 tags, e.g. fr-FR,en-GB' },
    arguments: { type: 'array', items: { type: 'string' }, title: 'Launch Arguments' },
    timeoutMs: TIMEOUT_PROPERTY,
  },
  required: ['packageName'],
  outputs: [{ name: 'message', dataType: 'string', description: 'Tool message' }],
  tags: ['app', 'launch'],
});

export const mobileOpenUrlDesigner = designer({
  id: 'mobile_open_url',
  name: 'Mobile Open URL',
  description: 'Open an http(s) URL in the device browser',
  icon: 'open_in_browser',
  color: '#1565c0',
  properties: {
    device: DEVICE_PROPERTY,
    url: { type: 'string', title: 'URL', description: 'http:// or https:// URL (supports ${variable})' },
    timeoutMs: TIMEOUT_PROPERTY,
  },
  required: ['url'],
  outputs: [{ name: 'message', dataType: 'string', description: 'Tool message' }],
  tags: ['url', 'browser'],
});

export const mobileLogsDesigner = designer({
  id: 'mobile_logs',
  name: 'Mobile Device Logs',
  description: 'Collect live device logs (logcat on Android, unified log on iOS) as JSON objects',
  icon: 'article',
  color: '#4e342e',
  properties: {
    device: DEVICE_PROPERTY,
    limit: { type: 'number', title: 'Limit', description: 'Stop after this many entries (tool default 100)' },
    filter: {
      type: 'array',
      items: { type: 'string' },
      title: 'Filters',
      description: 'key=value includes, key!=value excludes (pid, process, tag, level, subsystem, category, message)',
    },
    timeoutMs: TIMEOUT_PROPERTY,
  },
  outputs: [
    { name: 'entries', dataType: 'array', description: 'Log entries (parsed JSON lines)' },
    { name: 'count', dataType: 'number', description: 'Number of entries' },
  ],
  tags: ['logs', 'debug'],
});

export const mobileRecordDesigner = designer({
  id: 'mobile_record',
  name: 'Mobile Screen Recording',
  description: 'Start or stop a screen recording of the device (mp4)',
  icon: 'videocam',
  color: '#ad1457',
  properties: {
    device: DEVICE_PROPERTY,
    action: { type: 'string', title: 'Action', enum: ['start', 'stop'], default: 'start' },
    output: { type: 'string', title: 'Output File', description: 'start only: path to save the .mp4 to' },
    timeLimit: { type: 'number', title: 'Time Limit (s)', description: 'start only: maximum duration in seconds' },
    timeoutMs: TIMEOUT_PROPERTY,
  },
  required: ['action'],
  defaults: { action: 'start' },
  outputs: [
    { name: 'action', dataType: 'string', description: 'start or stop' },
    { name: 'message', dataType: 'string', description: 'Tool message (recording path / duration)' },
  ],
  tags: ['recording', 'video'],
});

export const mobileCallDesigner = designer({
  id: 'mobile_call',
  name: 'Mobile MCP Call',
  description: 'Call any mobile-mcp tool by name (escape hatch: swipe, drag, install app, crashes, orientation, clipboard, batch …)',
  icon: 'phone_iphone',
  color: '#4527a0',
  properties: {
    device: DEVICE_PROPERTY,
    tool: { type: 'string', title: 'MCP Tool', description: 'e.g. mobile_swipe_on_screen' },
    args: {
      type: 'object',
      title: 'Arguments',
      description: 'Tool arguments (device is filled in from config/variables when omitted)',
      additionalProperties: true,
    },
    timeoutMs: TIMEOUT_PROPERTY,
  },
  required: ['tool'],
  outputs: [
    { name: 'tool', dataType: 'string', description: 'The tool called' },
    { name: 'text', dataType: 'string', description: 'Tool text result' },
    { name: 'json', dataType: 'object', description: 'Parsed JSON result, when the text is JSON' },
  ],
  tags: ['call', 'tool', 'escape-hatch'],
});

/** Mobile workflow step providers (registered by reactory-reactor). */
export const mobileWorkflowStepProviders: ReactorStepProvider[] = [
  {
    stepType: 'mobile_devices',
    constructor: MobileDevicesStep as unknown as Reactory.Workflow.IStepConstructor,
    options: { description: 'List Android/iOS devices, simulators and emulators and select the device', version: '1.0.0' },
    definition: mobileDevicesDesigner,
  },
  {
    stepType: 'mobile_elements',
    constructor: MobileElementsStep as unknown as Reactory.Workflow.IStepConstructor,
    options: { description: 'List the on-screen elements (accessibility tree) with refs and coordinates', version: '1.0.0' },
    definition: mobileElementsDesigner,
  },
  {
    stepType: 'mobile_screenshot',
    constructor: MobileScreenshotStep as unknown as Reactory.Workflow.IStepConstructor,
    options: { description: 'Capture the device screen into the workflow artifacts folder', version: '1.0.0' },
    definition: mobileScreenshotDesigner,
  },
  {
    stepType: 'mobile_click',
    constructor: MobileClickStep as unknown as Reactory.Workflow.IStepConstructor,
    options: { description: 'Tap an element by ref or at x/y coordinates (tap, double tap, long press)', version: '1.0.0' },
    definition: mobileClickDesigner,
  },
  {
    stepType: 'mobile_type',
    constructor: MobileTypeStep as unknown as Reactory.Workflow.IStepConstructor,
    options: { description: 'Type text into the focused field, optionally submit', version: '1.0.0' },
    definition: mobileTypeDesigner,
  },
  {
    stepType: 'mobile_press_button',
    constructor: MobilePressButtonStep as unknown as Reactory.Workflow.IStepConstructor,
    options: { description: 'Press a device button (HOME, BACK, ENTER …)', version: '1.0.0' },
    definition: mobilePressButtonDesigner,
  },
  {
    stepType: 'mobile_launch_app',
    constructor: MobileLaunchAppStep as unknown as Reactory.Workflow.IStepConstructor,
    options: { description: 'Launch an app by package name / bundle id', version: '1.0.0' },
    definition: mobileLaunchAppDesigner,
  },
  {
    stepType: 'mobile_open_url',
    constructor: MobileOpenUrlStep as unknown as Reactory.Workflow.IStepConstructor,
    options: { description: 'Open an http(s) URL in the device browser', version: '1.0.0' },
    definition: mobileOpenUrlDesigner,
  },
  {
    stepType: 'mobile_logs',
    constructor: MobileLogsStep as unknown as Reactory.Workflow.IStepConstructor,
    options: { description: 'Collect live device logs as JSON objects', version: '1.0.0' },
    definition: mobileLogsDesigner,
  },
  {
    stepType: 'mobile_record',
    constructor: MobileRecordStep as unknown as Reactory.Workflow.IStepConstructor,
    options: { description: 'Start or stop a screen recording of the device', version: '1.0.0' },
    definition: mobileRecordDesigner,
  },
  {
    stepType: 'mobile_call',
    constructor: MobileCallStep as unknown as Reactory.Workflow.IStepConstructor,
    options: { description: 'Call any mobile-mcp tool by name (escape hatch)', version: '1.0.0' },
    definition: mobileCallDesigner,
  },
];

export default mobileWorkflowStepProviders;
