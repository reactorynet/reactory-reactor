/**
 * Unit tests for the mobile workflow steps (mobile-next/mobile-mcp via MCP).
 *
 * The MCP client is mocked at the module boundary (`callMobileMcpTool`); the
 * step classes, template resolution, device resolution and output shaping are
 * exercised for real.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

jest.mock('../mobile/mobileMcpClient', () => ({
  callMobileMcpTool: jest.fn(),
  resetMobileMcpClients: jest.fn(async () => undefined),
  normaliseMobileToolResult: jest.fn(),
  MOBILE_MCP_SERVER_ID: 'mobile',
  DEFAULT_MOBILE_TOOL_TIMEOUT_MS: 120000,
}));

import { callMobileMcpTool } from '../mobile/mobileMcpClient';
import { MobileDevicesStep } from '../mobile/MobileDevicesStep';
import { MobileElementsStep, parseElementsText } from '../mobile/MobileElementsStep';
import { MobileScreenshotStep } from '../mobile/MobileScreenshotStep';
import { MobileClickStep } from '../mobile/MobileClickStep';
import { MobileTypeStep } from '../mobile/MobileTypeStep';
import { MobilePressButtonStep } from '../mobile/MobilePressButtonStep';
import { MobileLaunchAppStep } from '../mobile/MobileLaunchAppStep';
import { MobileOpenUrlStep } from '../mobile/MobileOpenUrlStep';
import { MobileLogsStep, parseLogLines } from '../mobile/MobileLogsStep';
import { MobileRecordStep } from '../mobile/MobileRecordStep';
import { MobileCallStep } from '../mobile/MobileCallStep';
import { workflowSteps } from '../index';

const mockCall = callMobileMcpTool as unknown as jest.Mock;

const textResult = (text: string) => {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { isError: false, text, json, images: [], content: [{ type: 'text', text }] };
};

const imageResult = (text: string, base64: string, mimeType = 'image/jpeg') => ({
  isError: false,
  text,
  json: undefined,
  images: [{ mimeType, data: base64 }],
  content: [
    { type: 'text', text },
    { type: 'image', mimeType, data: base64 },
  ],
});

const DEVICES = [
  { id: 'sim-1', name: 'iPhone 17 Pro', platform: 'ios', type: 'simulator', version: '26.5', state: 'online', model: 'iPhone17,1' },
  { id: 'real-1', name: "Werner's iPhone", platform: 'ios', type: 'real', version: '26.6.2', state: 'online', model: 'iPhone14,2' },
  { id: 'android-1', name: 'Pixel 3a', platform: 'android', type: 'emulator', version: '12', state: 'online' },
];

function makeContext(extra: any = {}) {
  return {
    inputs: {},
    workflowInputs: {},
    variables: {},
    env: {},
    stepResults: {},
    workflow: { id: 't', instanceId: 'inst-1', nameSpace: 'test', name: 'mobile', version: '1.0.0' },
    logger: { log: jest.fn(), error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
    ...extra,
  } as any;
}

describe('Mobile workflow steps', () => {
  beforeEach(() => {
    mockCall.mockReset();
  });

  describe('registration', () => {
    it.each([
      ['mobile_devices', MobileDevicesStep],
      ['mobile_elements', MobileElementsStep],
      ['mobile_screenshot', MobileScreenshotStep],
      ['mobile_click', MobileClickStep],
      ['mobile_type', MobileTypeStep],
      ['mobile_press_button', MobilePressButtonStep],
      ['mobile_launch_app', MobileLaunchAppStep],
      ['mobile_open_url', MobileOpenUrlStep],
      ['mobile_logs', MobileLogsStep],
      ['mobile_record', MobileRecordStep],
      ['mobile_call', MobileCallStep],
    ])('%s is registered in workflowSteps with a designer definition', (stepType, Klass) => {
      const provider: any = workflowSteps.find((p) => p.stepType === stepType);
      expect(provider).toBeDefined();
      expect(provider.constructor).toBe(Klass);
      expect(provider.definition?.id).toBe(stepType);
    });
  });

  describe('mobile_devices', () => {
    it('lists devices and selects the only one, storing variables.mobileDeviceId', async () => {
      mockCall.mockResolvedValue(textResult(JSON.stringify({ devices: [DEVICES[0]] })));
      const context = makeContext();

      const result = await new MobileDevicesStep('devices', {}).execute(context);

      expect(result.success).toBe(true);
      expect(result.outputs.count).toBe(1);
      expect(result.outputs.deviceId).toBe('sim-1');
      expect(result.outputs.devices).toHaveLength(1);
      expect(context.variables.mobileDeviceId).toBe('sim-1');
    });

    it('filters by platform', async () => {
      mockCall.mockResolvedValue(textResult(JSON.stringify({ devices: DEVICES })));
      const context = makeContext();

      const result = await new MobileDevicesStep('devices', { platform: 'android' }).execute(context);

      expect(result.success).toBe(true);
      expect(result.outputs.devices).toHaveLength(1);
      expect(result.outputs.deviceId).toBe('android-1');
      expect(context.variables.mobileDeviceId).toBe('android-1');
    });

    it('selects by name and reports a missing device clearly', async () => {
      mockCall.mockResolvedValue(textResult(JSON.stringify({ devices: DEVICES })));

      const ok = await new MobileDevicesStep('devices', { device: "Werner's iPhone" }).execute(makeContext());
      expect(ok.success).toBe(true);
      expect(ok.outputs.deviceId).toBe('real-1');

      const missing = await new MobileDevicesStep('devices', { device: 'nope' }).execute(makeContext());
      expect(missing.success).toBe(false);
      expect(missing.error).toContain('not available');
    });

    it('returns the device list without a selection when several devices remain', async () => {
      mockCall.mockResolvedValue(textResult(JSON.stringify({ devices: DEVICES })));
      const context = makeContext();

      const result = await new MobileDevicesStep('devices', {}).execute(context);

      expect(result.success).toBe(true);
      expect(result.outputs.count).toBe(3);
      expect(result.outputs.deviceId).toBeUndefined();
      expect(context.variables.mobileDeviceId).toBeUndefined();
    });
  });

  describe('device resolution', () => {
    it('uses variables.mobileDeviceId without listing devices', async () => {
      mockCall.mockResolvedValue(textResult('Pressed the button: HOME'));
      const context = makeContext({ variables: { mobileDeviceId: 'sim-1' } });

      const result = await new MobilePressButtonStep('btn', { button: 'HOME' }).execute(context);

      expect(result.success).toBe(true);
      expect(mockCall).toHaveBeenCalledWith('mobile_press_button', { device: 'sim-1', button: 'HOME' }, expect.anything());
    });

    it('resolves the templated device from a previous step output', async () => {
      mockCall.mockResolvedValue(textResult('Pressed the button: HOME'));
      const context = makeContext({
        stepResults: { devices: { outputs: { deviceId: 'real-1' } } },
      });

      const result = await new MobilePressButtonStep('btn', { button: 'HOME', device: '${steps.devices.outputs.deviceId}' }).execute(context);

      expect(result.success).toBe(true);
      expect(mockCall).toHaveBeenCalledWith('mobile_press_button', { device: 'real-1', button: 'HOME' }, expect.anything());
    });

    it('auto-selects the only device when none is given', async () => {
      mockCall
        .mockResolvedValueOnce(textResult(JSON.stringify({ devices: [DEVICES[0]] })))
        .mockResolvedValueOnce(textResult('Pressed the button: HOME'));
      const context = makeContext();

      const result = await new MobilePressButtonStep('btn', { button: 'HOME' }).execute(context);

      expect(result.success).toBe(true);
      expect(mockCall).toHaveBeenNthCalledWith(1, 'mobile_list_available_devices', {}, expect.anything());
      expect(mockCall).toHaveBeenNthCalledWith(2, 'mobile_press_button', { device: 'sim-1', button: 'HOME' }, expect.anything());
      expect(context.variables.mobileDeviceId).toBe('sim-1');
    });

    it('fails with an actionable message when several devices are available', async () => {
      mockCall.mockResolvedValue(textResult(JSON.stringify({ devices: DEVICES })));

      const result = await new MobilePressButtonStep('btn', { button: 'HOME' }).execute(makeContext());

      expect(result.success).toBe(false);
      expect(result.error).toContain('Multiple mobile devices');
    });
  });

  describe('mobile_elements', () => {
    it('parses the json elements from the tool text', () => {
      const text = 'Found these elements on screen: [{"ref":"@e1","type":"Icon","label":"Safari","coordinates":{"x":1,"y":2,"width":3,"height":4}}]';
      const parsed = parseElementsText(text);
      expect(parsed).toHaveLength(1);
      expect(parsed[0].ref).toBe('@e1');
      expect(parseElementsText('not json')).toEqual([]);
    });

    it('returns the elements and the count', async () => {
      const elements = [
        { ref: '@e1', type: 'Icon', label: 'Safari' },
        { ref: '@e2', type: 'Icon', label: 'Messages' },
      ];
      mockCall.mockResolvedValue(textResult(`Found these elements on screen: ${JSON.stringify(elements)}`));
      const context = makeContext({ variables: { mobileDeviceId: 'sim-1' } });

      const result = await new MobileElementsStep('snap', {}).execute(context);

      expect(result.success).toBe(true);
      expect(result.outputs.count).toBe(2);
      expect(result.outputs.elements).toEqual(elements);
      expect(result.outputs.firstRef).toBe('@e1');
      expect(mockCall).toHaveBeenCalledWith('mobile_list_elements_on_screen', { device: 'sim-1', format: 'json' }, expect.anything());
    });

    it('caps the number of elements returned', async () => {
      const elements = Array.from({ length: 5 }, (_, i) => ({ ref: `@e${i}` }));
      mockCall.mockResolvedValue(textResult(`Found these elements on screen: ${JSON.stringify(elements)}`));

      const result = await new MobileElementsStep('snap', { maxElements: 2 }).execute(makeContext({ variables: { mobileDeviceId: 'sim-1' } }));

      expect(result.outputs.count).toBe(5);
      expect(result.outputs.returned).toBe(2);
      expect(result.outputs.elements).toHaveLength(2);
    });
  });

  describe('mobile_screenshot', () => {
    const ORIGIN_DATA = process.env.REACTORY_DATA;
    let tempData: string;

    beforeEach(() => {
      tempData = fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-step-'));
      process.env.REACTORY_DATA = tempData;
    });

    afterEach(() => {
      fs.rmSync(tempData, { recursive: true, force: true });
      if (ORIGIN_DATA === undefined) delete process.env.REACTORY_DATA;
      else process.env.REACTORY_DATA = ORIGIN_DATA;
    });

    it('writes the image to the artifacts directory and parses the screen mapping', async () => {
      const base64 = Buffer.from('fake-jpeg-bytes').toString('base64');
      mockCall.mockResolvedValue(
        imageResult(
          'Screenshot is 184x400. Screen coordinates are 402x874. To tap something you see in this screenshot, multiply its x by 2.185 and y by 2.185.',
          base64
        )
      );
      const context = makeContext({ variables: { mobileDeviceId: 'sim-1' } });

      const result = await new MobileScreenshotStep('shot', { name: 'home' }).execute(context);

      expect(result.success).toBe(true);
      expect(fs.existsSync(result.outputs.path)).toBe(true);
      expect(path.dirname(result.outputs.path)).toContain(path.join('workflows', 'artifacts', 'mobile', 'inst-1'));
      expect(result.outputs.sizeKb).toBeGreaterThanOrEqual(0);
      expect(result.outputs.screenWidth).toBe(402);
      expect(result.outputs.screenHeight).toBe(874);
      expect(result.outputs.imageWidth).toBe(184);
      expect(result.outputs.imageHeight).toBe(400);
      expect(result.outputs.base64).toBeUndefined();
    });

    it('fails when the tool returns no image', async () => {
      mockCall.mockResolvedValue(textResult('something went wrong'));

      const result = await new MobileScreenshotStep('shot', {}).execute(makeContext({ variables: { mobileDeviceId: 'sim-1' } }));

      expect(result.success).toBe(false);
      expect(result.error).toContain('no image');
    });
  });

  describe('mobile_click', () => {
    it('requires ref or coordinates in validateConfig', () => {
      const step = new MobileClickStep('tap', {});
      expect(step.validateConfig({}).valid).toBe(false);
      expect(step.validateConfig({ ref: '@e1' }).valid).toBe(true);
      expect(step.validateConfig({ x: 10, y: 20 }).valid).toBe(true);
      expect(step.validateConfig({ action: 'explode', ref: '@e1' }).valid).toBe(false);
    });

    it('taps an element by ref', async () => {
      mockCall.mockResolvedValue(textResult('Clicked on element @e1'));
      const context = makeContext({ variables: { mobileDeviceId: 'sim-1' } });

      const result = await new MobileClickStep('tap', { ref: '@e1' }).execute(context);

      expect(result.success).toBe(true);
      expect(mockCall).toHaveBeenCalledWith('mobile_click_on_screen_at_coordinates', { device: 'sim-1', ref: '@e1' }, expect.anything());
    });

    it('routes double_tap and long_press to their tools', async () => {
      mockCall.mockResolvedValue(textResult('ok'));
      const context = makeContext({ variables: { mobileDeviceId: 'sim-1' } });

      await new MobileClickStep('tap', { ref: '@e1', action: 'double_tap' }).execute(context);
      expect(mockCall).toHaveBeenCalledWith('mobile_double_tap_on_screen', { device: 'sim-1', ref: '@e1' }, expect.anything());

      mockCall.mockClear();
      await new MobileClickStep('tap', { x: 5, y: 6, action: 'long_press', duration: 800 }).execute(context);
      expect(mockCall).toHaveBeenCalledWith(
        'mobile_long_press_on_screen_at_coordinates',
        { device: 'sim-1', x: 5, y: 6, duration: 800 },
        expect.anything()
      );
    });

    it('fails when the tool returns isError', async () => {
      mockCall.mockResolvedValue({ isError: true, text: 'element not found', images: [], content: [] });

      const result = await new MobileClickStep('tap', { ref: '@e99' }).execute(makeContext({ variables: { mobileDeviceId: 'sim-1' } }));

      expect(result.success).toBe(false);
      expect(result.error).toContain('element not found');
    });
  });

  describe('mobile_type', () => {
    it('types text with submit', async () => {
      mockCall.mockResolvedValue(textResult('Typed text'));
      const context = makeContext({ variables: { mobileDeviceId: 'sim-1' } });

      const result = await new MobileTypeStep('type', { text: 'hello', submit: true }).execute(context);

      expect(result.success).toBe(true);
      expect(mockCall).toHaveBeenCalledWith('mobile_type_keys', { device: 'sim-1', text: 'hello', submit: true }, expect.anything());
    });

    it('rejects empty text', async () => {
      const result = await new MobileTypeStep('type', { text: '  ' }).execute(makeContext());
      expect(result.success).toBe(false);
    });
  });

  describe('mobile_press_button', () => {
    it('upper-cases the button name and sends it', async () => {
      mockCall.mockResolvedValue(textResult('Pressed the button: HOME'));

      const result = await new MobilePressButtonStep('btn', { button: 'home' }).execute(makeContext({ variables: { mobileDeviceId: 'sim-1' } }));

      expect(result.success).toBe(true);
      expect(result.outputs.button).toBe('HOME');
      expect(mockCall).toHaveBeenCalledWith('mobile_press_button', { device: 'sim-1', button: 'HOME' }, expect.anything());
    });

    it('requires a button', () => {
      expect(new MobilePressButtonStep('btn', {}).validateConfig({}).valid).toBe(false);
    });
  });

  describe('mobile_launch_app', () => {
    it('launches the app with optional locale and arguments', async () => {
      mockCall.mockResolvedValue(textResult('Launched com.example.app'));
      const context = makeContext({ variables: { mobileDeviceId: 'sim-1' } });

      const result = await new MobileLaunchAppStep('app', {
        packageName: 'com.example.app',
        locale: 'fr-FR',
        arguments: ['-FeatureX', 'YES'],
      }).execute(context);

      expect(result.success).toBe(true);
      expect(mockCall).toHaveBeenCalledWith(
        'mobile_launch_app',
        { device: 'sim-1', packageName: 'com.example.app', locale: 'fr-FR', arguments: ['-FeatureX', 'YES'] },
        expect.anything()
      );
    });

    it('requires a packageName', () => {
      expect(new MobileLaunchAppStep('app', {}).validateConfig({}).valid).toBe(false);
    });
  });

  describe('mobile_open_url', () => {
    it('opens an http url', async () => {
      mockCall.mockResolvedValue(textResult('Opened URL: https://example.com'));

      const result = await new MobileOpenUrlStep('open', { url: 'https://example.com' }).execute(makeContext({ variables: { mobileDeviceId: 'sim-1' } }));

      expect(result.success).toBe(true);
      expect(mockCall).toHaveBeenCalledWith('mobile_open_url', { device: 'sim-1', url: 'https://example.com' }, expect.anything());
    });

    it('refuses non-http urls', async () => {
      expect(new MobileOpenUrlStep('open', {}).validateConfig({ url: 'javascript:alert(1)' }).valid).toBe(false);
      const result = await new MobileOpenUrlStep('open', { url: 'javascript:alert(1)' }).execute(makeContext());
      expect(result.success).toBe(false);
    });

    it('accepts a templated url in validateConfig and resolves it at run time', async () => {
      // validateConfig runs at step creation, before template resolution — a
      // `${input.url}` template must pass; the resolved URL is checked in executeStep.
      expect(new MobileOpenUrlStep('open', {}).validateConfig({ url: '${input.url}' }).valid).toBe(true);

      mockCall.mockResolvedValue(textResult('Opened URL: https://example.com'));
      const context = makeContext({
        workflowInputs: { url: 'https://example.com' },
        variables: { mobileDeviceId: 'sim-1' },
      });

      const result = await new MobileOpenUrlStep('open', { url: '${input.url}' }).execute(context);
      expect(result.success).toBe(true);
      expect(mockCall).toHaveBeenCalledWith('mobile_open_url', { device: 'sim-1', url: 'https://example.com' }, expect.anything());
    });
  });

  describe('mobile_logs', () => {
    it('parses JSON lines into entries', () => {
      expect(parseLogLines('{"message":"a"}\n{"message":"b"}')).toHaveLength(2);
      expect(parseLogLines('No log entries received')).toEqual([]);
      expect(parseLogLines('plain line')).toEqual([{ message: 'plain line' }]);
    });

    it('returns the entries and count', async () => {
      const text = '{"message":"a","level":"Debug"}\n{"message":"b","level":"Error"}';
      mockCall.mockResolvedValue(textResult(text));

      const result = await new MobileLogsStep('logs', { limit: 5 }).execute(makeContext({ variables: { mobileDeviceId: 'sim-1' } }));

      expect(result.success).toBe(true);
      expect(result.outputs.entries).toHaveLength(2);
      expect(result.outputs.count).toBe(2);
      expect(mockCall).toHaveBeenCalledWith('mobile_get_device_logs', { device: 'sim-1', limit: 5 }, expect.anything());
    });
  });

  describe('mobile_record', () => {
    it('starts and stops the recording', async () => {
      mockCall.mockResolvedValue(textResult('Recording started'));
      const context = makeContext({ variables: { mobileDeviceId: 'sim-1' } });

      const start = await new MobileRecordStep('rec', { action: 'start', timeLimit: 30 }).execute(context);
      expect(start.success).toBe(true);
      expect(mockCall).toHaveBeenCalledWith('mobile_start_screen_recording', { device: 'sim-1', timeLimit: 30 }, expect.anything());

      mockCall.mockClear();
      await new MobileRecordStep('rec', { action: 'stop' }).execute(context);
      expect(mockCall).toHaveBeenCalledWith('mobile_stop_screen_recording', { device: 'sim-1' }, expect.anything());
    });

    it('requires a valid action', () => {
      expect(new MobileRecordStep('rec', {}).validateConfig({}).valid).toBe(false);
      expect(new MobileRecordStep('rec', {}).validateConfig({ action: 'start' }).valid).toBe(true);
    });
  });

  describe('mobile_call', () => {
    it('calls any mobile_* tool, filling the device in from the variable', async () => {
      mockCall.mockResolvedValue(textResult('swiped'));
      const context = makeContext({ variables: { mobileDeviceId: 'sim-1' } });

      const result = await new MobileCallStep('call', {
        tool: 'mobile_swipe_on_screen',
        args: { direction: 'up' },
      }).execute(context);

      expect(result.success).toBe(true);
      expect(result.outputs.tool).toBe('mobile_swipe_on_screen');
      expect(mockCall).toHaveBeenCalledWith('mobile_swipe_on_screen', { direction: 'up', device: 'sim-1' }, expect.anything());
    });

    it('resolves templates inside args', async () => {
      mockCall.mockResolvedValue(textResult('ok'));
      const context = makeContext({
        variables: { mobileDeviceId: 'sim-1' },
        workflowInputs: { direction: 'down' },
      });

      await new MobileCallStep('call', { tool: 'mobile_swipe_on_screen', args: { direction: '${input.direction}' } }).execute(context);

      expect(mockCall).toHaveBeenCalledWith('mobile_swipe_on_screen', { direction: 'down', device: 'sim-1' }, expect.anything());
    });

    it('rejects a tool that is not a mobile_* MCP tool', () => {
      expect(new MobileCallStep('call', {}).validateConfig({ tool: 'shell' }).valid).toBe(false);
      expect(new MobileCallStep('call', {}).validateConfig({ tool: 'mobile_list_crashes' }).valid).toBe(true);
    });
  });
});
