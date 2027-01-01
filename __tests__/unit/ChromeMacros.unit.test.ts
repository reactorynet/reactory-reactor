import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import mongoose from 'mongoose';
import type { ChatState } from '../../ai/openai/types/chat';

// ── Mock service (ReactorChromeBridgeService + its cdp driver) ────────────────

const mockSession = {
  isAttached: jest.fn(() => true),
  snapshot: jest.fn(),
  click: jest.fn(),
  fill: jest.fn(),
  hover: jest.fn(),
  typeText: jest.fn(),
  pressKey: jest.fn(),
  handleDialog: jest.fn(),
  navigate: jest.fn(),
  waitFor: jest.fn(),
  evaluate: jest.fn(),
  screenshot: jest.fn(),
  resize: jest.fn(),
  consoleMessagesList: jest.fn(),
  networkRequestsList: jest.fn(),
  networkRequestById: jest.fn(),
};

const mockCdp = {
  attach: jest.fn(),
  detach: jest.fn(),
  requireSession: jest.fn(() => mockSession),
  getSession: jest.fn(() => mockSession),
  attachedTabIds: jest.fn(() => [42]),
  navigate: jest.fn(),
};

const mockSvc = {
  listDevices: jest.fn(),
  openSession: jest.fn(),
  closeSession: jest.fn(),
  listSessions: jest.fn(),
  getSession: jest.fn(),
  touchSession: jest.fn(),
  listTabs: jest.fn(),
  sendCommand: jest.fn(),
  cdp: mockCdp,
};

jest.mock('@reactory/server-core/logging', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

// ── Helpers ───────────────────────────────────────────────────────────────────

const LEASE = {
  sessionId: 'sess-1',
  userId: 'user-123',
  deviceId: 'dev-1',
  createdAt: new Date('2026-01-01T00:00:00Z'),
  lastUsedAt: new Date('2026-01-01T00:00:01Z'),
};

function makeState(overrides: Partial<ChatState> = {}): ChatState {
  return {
    context: {
      getService: jest.fn((fqn: string) => {
        if (fqn === 'reactor.ReactorChromeBridgeService@1.0.0') return mockSvc;
        return undefined;
      }),
    } as unknown as Reactory.Server.IReactoryContext,
    user: { id: 'user-123' } as unknown as Reactory.Models.IUserDocument,
    vars: { chromeSessionId: 'sess-1', chromeDeviceId: 'dev-1', chromeTabId: 42 },
    id: 'chat-1',
    personaId: 'reactor',
    ...overrides,
  } as ChatState;
}

describe('Chrome Macros', () => {
  let macros: typeof import('../../ai/macro/chrome/macro');

  beforeEach(async () => {
    jest.clearAllMocks();
    mockCdp.requireSession.mockReturnValue(mockSession as any);
    mockCdp.getSession.mockReturnValue(mockSession as any);
    mockCdp.attachedTabIds.mockReturnValue([42]);
    mockSvc.getSession.mockReturnValue(LEASE as any);
    mockSession.isAttached.mockReturnValue(true);
    macros = await import('../../ai/macro/chrome/macro');
  });

  // ── Registry contract ─────────────────────────────────────────────────────

  describe('ChromeMacros registry', () => {
    it('exports 25 MacroComponentDefinitions', () => {
      expect(macros.ChromeMacros).toHaveLength(25);
    });

    it('every tool name starts with chrome_ and is registered once', () => {
      const names = macros.ChromeMacros.map((reg) => reg.tools?.[0]?.function?.name);
      expect(names.every((n) => typeof n === 'string' && n.startsWith('chrome_'))).toBe(true);
      expect(new Set(names).size).toBe(names.length);
    });

    it('read-only macros have safeForAutoExecution=true', () => {
      const readOnly = [
        'chrome_list_devices',
        'chrome_close_session',
        'chrome_list_sessions',
        'chrome_session_info',
        'chrome_list_pages',
        'chrome_wait_for',
        'chrome_snapshot',
        'chrome_screenshot',
        'chrome_list_console_messages',
        'chrome_get_console_message',
        'chrome_list_network_requests',
        'chrome_get_network_request',
        'chrome_resize',
      ];
      for (const reg of macros.ChromeMacros) {
        const tool = reg.tools?.[0];
        if (readOnly.includes(tool?.function?.name ?? '')) {
          expect(tool?.safeForAutoExecution).toBe(true);
        }
      }
    });

    it('mutating macros do not have safeForAutoExecution=true', () => {
      const mutating = [
        'chrome_open_session',
        'chrome_new_page',
        'chrome_select_page',
        'chrome_close_page',
        'chrome_navigate',
        'chrome_evaluate',
        'chrome_click',
        'chrome_fill',
        'chrome_type_text',
        'chrome_hover',
        'chrome_press_key',
        'chrome_handle_dialog',
      ];
      for (const reg of macros.ChromeMacros) {
        const tool = reg.tools?.[0];
        if (mutating.includes(tool?.function?.name ?? '')) {
          expect(tool?.safeForAutoExecution).not.toBe(true);
        }
      }
    });

    it('each tool has an object parameter schema', () => {
      for (const reg of macros.ChromeMacros) {
        const params = reg.tools?.[0]?.function?.parameters;
        expect(params?.type).toBe('object');
        expect(params?.properties).toBeDefined();
      }
    });

    it('all macros are restricted to DEVELOPER and ADMIN', () => {
      for (const reg of macros.ChromeMacros) {
        expect(reg.roles).toEqual(expect.arrayContaining(['DEVELOPER', 'ADMIN']));
      }
    });
  });

  // ── Session / device ──────────────────────────────────────────────────────

  describe('chrome_list_devices', () => {
    it('lists the paired devices', async () => {
      mockSvc.listDevices.mockResolvedValue([
        { deviceId: 'dev-1', label: 'Dev Chrome', connected: true },
        { deviceId: 'dev-2', label: 'QA Chrome', connected: false },
      ]);

      const result = await macros.ChromeListDevices({}, makeState());

      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({ count: 2, connected: 1 });
      expect(result.instructions).toContain('Dev Chrome');
    });

    it('returns an error when the service is unavailable', async () => {
      const state = makeState({ context: { getService: jest.fn(() => undefined) } as any });
      const result = await macros.ChromeListDevices({}, state);
      expect(result.success).toBe(false);
      expect(result.error).toContain('not available');
    });

    it('resolves the owner id from the conversation user ObjectId (not its Buffer .id)', async () => {
      // state.user is conversation.user — a mongoose ObjectId, whose `.id` is a
      // Buffer. String(objectId.id) is binary, so the device lookup matched
      // nothing and the tool reported 0 devices.
      const userId = new mongoose.Types.ObjectId();
      mockSvc.listDevices.mockResolvedValue([]);

      const result = await macros.ChromeListDevices({}, makeState({ user: userId as any }));

      expect(result.success).toBe(true);
      expect(mockSvc.listDevices).toHaveBeenCalledWith(userId.toHexString());
    });

    it('also accepts a document shape with _id and a plain { id } shape', async () => {
      const userId = new mongoose.Types.ObjectId();
      mockSvc.listDevices.mockResolvedValue([]);

      await macros.ChromeListDevices({}, makeState({ user: { _id: userId } as any }));
      expect(mockSvc.listDevices).toHaveBeenLastCalledWith(userId.toHexString());

      await macros.ChromeListDevices({}, makeState({ user: { id: 'user-123' } as any }));
      expect(mockSvc.listDevices).toHaveBeenLastCalledWith('user-123');
    });
  });

  describe('chrome_open_session', () => {
    it('auto-selects the only connected device and stores the session in state.vars', async () => {
      mockSvc.listDevices.mockResolvedValue([{ deviceId: 'dev-1', label: 'Dev', connected: true }]);
      mockSvc.openSession.mockResolvedValue({ ...LEASE, sessionId: 'sess-new' });

      const state = makeState({ vars: {} });
      const result = await macros.ChromeOpenSession({}, state);

      expect(result.success).toBe(true);
      expect(state.vars!.chromeSessionId).toBe('sess-new');
      expect(state.vars!.chromeDeviceId).toBe('dev-1');
      expect(mockSvc.openSession).toHaveBeenCalledWith({
        userId: 'user-123',
        deviceId: 'dev-1',
        chatSessionId: 'chat-1',
      });
      expect(result.instructions).toContain('sess-new');
    });

    it('uses the explicit deviceId over auto-selection', async () => {
      mockSvc.openSession.mockResolvedValue({ ...LEASE, sessionId: 'sess-2' });
      const state = makeState({ vars: {} });
      await macros.ChromeOpenSession({ deviceId: 'dev-2' }, state);
      expect(mockSvc.openSession).toHaveBeenCalledWith(
        expect.objectContaining({ deviceId: 'dev-2' }),
      );
    });

    it('asks for deviceId when multiple devices are connected', async () => {
      mockSvc.listDevices.mockResolvedValue([
        { deviceId: 'dev-1', label: 'A', connected: true },
        { deviceId: 'dev-2', label: 'B', connected: true },
      ]);
      const result = await macros.ChromeOpenSession({}, makeState({ vars: {} }));
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/multiple/i);
    });

    it('errors when nothing is connected', async () => {
      mockSvc.listDevices.mockResolvedValue([{ deviceId: 'dev-1', label: 'A', connected: false }]);
      const result = await macros.ChromeOpenSession({}, makeState({ vars: {} }));
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/no connected chrome device/i);
    });

    it('surfaces the service error (e.g. a lease is already open)', async () => {
      mockSvc.openSession.mockRejectedValue(new Error('a Chrome session is already open (sess-1); close it first'));
      const result = await macros.ChromeOpenSession({ deviceId: 'dev-1' }, makeState());
      expect(result.success).toBe(false);
      expect(result.error).toContain('already open');
    });
  });

  describe('chrome_close_session', () => {
    it('closes the session and clears the session vars', async () => {
      mockSvc.closeSession.mockResolvedValue(true);
      const state = makeState();

      const result = await macros.ChromeCloseSession({}, state);

      expect(result.success).toBe(true);
      expect(mockSvc.closeSession).toHaveBeenCalledWith('sess-1', 'user-123');
      expect(state.vars!.chromeSessionId).toBeUndefined();
      expect(state.vars!.chromeTabId).toBeUndefined();
    });

    it('leaves another session in state untouched', async () => {
      mockSvc.closeSession.mockResolvedValue(true);
      const state = makeState({ vars: { chromeSessionId: 'sess-active', chromeDeviceId: 'dev-1' } });
      await macros.ChromeCloseSession({ sessionId: 'sess-other' }, state);
      expect(state.vars!.chromeSessionId).toBe('sess-active');
    });

    it('reports when the session was not open', async () => {
      mockSvc.closeSession.mockResolvedValue(false);
      const result = await macros.ChromeCloseSession({}, makeState());
      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({ closed: false });
    });

    it('errors when no session id is available', async () => {
      const result = await macros.ChromeCloseSession({}, makeState({ vars: {} }));
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/no chrome session/i);
    });
  });

  describe('chrome_list_sessions', () => {
    it('lists leases with their attached tabs', async () => {
      mockSvc.listSessions.mockReturnValue([LEASE]);
      mockCdp.attachedTabIds.mockReturnValue([42, 43]);

      const result = await macros.ChromeListSessions({}, makeState());

      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({
        count: 1,
        sessions: [{ sessionId: 'sess-1', deviceId: 'dev-1', attachedTabs: [42, 43] }],
      });
    });
  });

  describe('chrome_session_info', () => {
    it('reports device state, attached tabs and the current page', async () => {
      mockSvc.listDevices.mockResolvedValue([
        { deviceId: 'dev-1', label: 'Dev Chrome', connected: true, browser: 'Chrome/159' },
      ]);
      mockSession.evaluate.mockImplementation(async (expression: string) => {
        if (expression === 'location.href') return 'http://localhost:3000/app';
        if (expression === 'document.title') return 'Reactory';
        return undefined;
      });

      const result = await macros.ChromeSessionInfo({}, makeState());

      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({
        sessionId: 'sess-1',
        deviceId: 'dev-1',
        attachedTabs: [42],
        currentTabId: 42,
        page: { url: 'http://localhost:3000/app', title: 'Reactory' },
      });
    });

    it('errors for a session that is not open', async () => {
      mockSvc.getSession.mockReturnValue(undefined);
      const result = await macros.ChromeSessionInfo({}, makeState());
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/not open/i);
    });
  });

  // ── Tabs / navigation ─────────────────────────────────────────────────────

  describe('chrome_list_pages', () => {
    it('annotates attached and current tabs', async () => {
      mockSvc.listTabs.mockResolvedValue([
        { id: 42, title: 'App', url: 'http://localhost:3000', active: true, status: 'complete' },
        { id: 43, title: 'Docs', url: 'https://docs.example.com', active: false, status: 'complete' },
      ]);

      const result = await macros.ChromeListPages({}, makeState());

      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({
        count: 2,
        tabs: [
          { id: 42, attached: true, current: true },
          { id: 43, attached: false, current: false },
        ],
      });
    });
  });

  describe('chrome_new_page', () => {
    it('creates a tab, attaches it and makes it current', async () => {
      mockSvc.sendCommand.mockResolvedValue({ tabId: 99 });
      mockCdp.attach.mockResolvedValue(mockSession);
      mockSession.waitForLoad = jest.fn().mockResolvedValue(undefined) as any;

      const state = makeState();
      const result = await macros.ChromeNewPage({ url: 'http://localhost:3000/new' }, state);

      expect(result.success).toBe(true);
      expect(mockSvc.sendCommand).toHaveBeenCalledWith('dev-1', 'tabs.create', {
        url: 'http://localhost:3000/new',
        active: true,
      });
      expect(mockCdp.attach).toHaveBeenCalledWith('dev-1', 99, { leaseId: 'sess-1' });
      expect(state.vars!.chromeTabId).toBe(99);
      expect(result.data).toMatchObject({ tabId: 99 });
    });

    it('defaults to about:blank and does not wait for load', async () => {
      mockSvc.sendCommand.mockResolvedValue({ tabId: 7 });
      mockCdp.attach.mockResolvedValue(mockSession);

      const result = await macros.ChromeNewPage({}, makeState());

      expect(result.success).toBe(true);
      expect(mockSvc.sendCommand).toHaveBeenCalledWith('dev-1', 'tabs.create', {
        url: 'about:blank',
        active: true,
      });
    });
  });

  describe('chrome_select_page', () => {
    it('attaches the tab, focuses it best-effort and makes it current', async () => {
      mockCdp.attach.mockResolvedValue(mockSession);
      mockSvc.sendCommand.mockResolvedValue({ focused: 43 });
      mockSvc.listTabs.mockResolvedValue([{ id: 43, title: 'Docs', url: 'https://docs.example.com' }]);

      const state = makeState();
      const result = await macros.ChromeSelectPage({ tabId: '43' }, state);

      expect(result.success).toBe(true);
      expect(mockCdp.attach).toHaveBeenCalledWith('dev-1', 43, { leaseId: 'sess-1' });
      expect(mockSvc.sendCommand).toHaveBeenCalledWith('dev-1', 'tabs.focus', { tabId: 43 });
      expect(state.vars!.chromeTabId).toBe(43);
    });

    it('still succeeds when tabs.focus is unsupported by the extension', async () => {
      mockCdp.attach.mockResolvedValue(mockSession);
      mockSvc.sendCommand.mockRejectedValue(new Error('unknown method: tabs.focus'));
      mockSvc.listTabs.mockResolvedValue([]);

      const result = await macros.ChromeSelectPage({ tabId: '43' }, makeState());
      expect(result.success).toBe(true);
    });

    it('requires a tabId', async () => {
      const result = await macros.ChromeSelectPage({} as any, makeState());
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/tabId is required/i);
    });
  });

  describe('chrome_close_page', () => {
    it('detaches and closes the current tab, clearing the current tab var', async () => {
      mockSvc.sendCommand.mockResolvedValue({ closed: 42 });
      const state = makeState();

      const result = await macros.ChromeClosePage({}, state);

      expect(result.success).toBe(true);
      expect(mockCdp.detach).toHaveBeenCalledWith('dev-1', 42);
      expect(mockSvc.sendCommand).toHaveBeenCalledWith('dev-1', 'tabs.close', { tabId: 42 });
      expect(state.vars!.chromeTabId).toBeUndefined();
    });

    it('closes an explicit tab without touching the current tab var', async () => {
      mockSvc.sendCommand.mockResolvedValue({ closed: 43 });
      const state = makeState();
      await macros.ChromeClosePage({ tabId: '43' }, state);
      expect(state.vars!.chromeTabId).toBe(42);
    });
  });

  describe('chrome_navigate', () => {
    it('attaches an unattached tab, then navigates through the policy-checked driver', async () => {
      mockCdp.getSession.mockReturnValue(undefined);
      mockCdp.attach.mockResolvedValue(mockSession);
      mockCdp.navigate.mockResolvedValue({ url: 'http://localhost:3000/home', title: 'Home' });

      const state = makeState();
      const result = await macros.ChromeNavigate({ url: 'http://localhost:3000/home' }, state);

      expect(result.success).toBe(true);
      expect(mockCdp.attach).toHaveBeenCalledWith('dev-1', 42, { leaseId: 'sess-1' });
      expect(mockCdp.navigate).toHaveBeenCalledWith('dev-1', 42, 'http://localhost:3000/home', {
        timeoutMs: undefined,
      });
      expect(state.vars!.chromeCurrentUrl).toBe('http://localhost:3000/home');
    });

    it('surfaces a POLICY_BLOCKED refusal from the driver', async () => {
      mockCdp.navigate.mockRejectedValue(new Error('URL blocked by policy: chrome://version (matches blocked pattern chrome://*)'));
      const result = await macros.ChromeNavigate({ url: 'chrome://version' }, makeState());
      expect(result.success).toBe(false);
      expect(result.error).toContain('blocked by policy');
    });

    it('falls back to the active tab when no current tab is set', async () => {
      mockSvc.listTabs.mockResolvedValue([{ id: 55, active: true, url: 'about:blank' }]);
      mockCdp.getSession.mockReturnValue(undefined);
      mockCdp.attach.mockResolvedValue(mockSession);
      mockCdp.navigate.mockResolvedValue({ url: 'http://localhost:3000/', title: 'App' });

      const state = makeState({ vars: { chromeSessionId: 'sess-1', chromeDeviceId: 'dev-1' } });
      const result = await macros.ChromeNavigate({ url: 'http://localhost:3000/' }, state);

      expect(result.success).toBe(true);
      expect(state.vars!.chromeTabId).toBe(55);
      expect(mockCdp.navigate).toHaveBeenCalledWith('dev-1', 55, 'http://localhost:3000/', expect.anything());
    });

    it('requires a url', async () => {
      const result = await macros.ChromeNavigate({} as any, makeState());
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/url is required/i);
    });
  });

  describe('chrome_wait_for', () => {
    it('passes the conditions and returns the elapsed time', async () => {
      mockSession.waitFor.mockResolvedValue({ elapsedMs: 120 });

      const result = await macros.ChromeWaitFor(
        { selector: '#app', text: 'Ready', timeoutMs: '5000' },
        makeState(),
      );

      expect(result.success).toBe(true);
      expect(mockSession.waitFor).toHaveBeenCalledWith(
        expect.objectContaining({ selector: '#app', text: 'Ready', timeoutMs: 5000 }),
      );
      expect(result.data).toMatchObject({ elapsedMs: 120 });
    });

    it('requires at least one condition', async () => {
      const result = await macros.ChromeWaitFor({}, makeState());
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/at least one/i);
    });
  });

  // ── Observation ───────────────────────────────────────────────────────────

  describe('chrome_snapshot', () => {
    it('returns the snapshot text and counts', async () => {
      const snap = {
        title: 'Test Page',
        url: 'http://localhost:3000/',
        nodeCount: 4,
        truncated: false,
        text: '# Test Page — http://localhost:3000/\n[e1] RootWebArea "Test Page"\n  [e2] button "Click me"',
        refs: {},
      };
      mockSession.snapshot.mockResolvedValue(snap);

      const result = await macros.ChromeSnapshot({ maxNodes: '200' }, makeState());

      expect(result.success).toBe(true);
      expect(mockSession.snapshot).toHaveBeenCalledWith({ maxNodes: 200 });
      expect(result.data).toMatchObject({
        nodeCount: 4,
        truncated: false,
        text: snap.text,
      });
      expect(result.instructions).toContain('uid');
    });
  });

  describe('chrome_screenshot', () => {
    const stateInClient = (userId: string, clientKey: string) => {
      const state: any = makeState();
      state.context.user = { _id: userId };
      state.context.partner = { key: clientKey };
      return state;
    };

    it('saves the png in the caller\'s own folder (client and user) and returns its path', async () => {
      mockSession.screenshot.mockResolvedValue({ data: Buffer.from('fakepng').toString('base64'), format: 'png', bytes: 7 });

      const result = await macros.ChromeScreenshot({ format: 'png' }, stateInClient('u1', 'client-a'));

      expect(result.success).toBe(true);
      expect(mockSession.screenshot).toHaveBeenCalledWith({ format: 'png', quality: undefined, fullPage: false });
      expect((result.data as any).path).toMatch(/chrome[\\/]client-a[\\/]u1[\\/]chrome_screenshot_\d+\.png$/);
      expect((result.data as any).format).toBe('png');
    });

    it('keeps a named screenshot in the caller\'s folder, with the format\'s extension', async () => {
      mockSession.screenshot.mockResolvedValue({ data: Buffer.from('fakepng').toString('base64'), format: 'png', bytes: 7 });

      const mine: any = await macros.ChromeScreenshot({ format: 'png', path: '/elsewhere/shot.txt' } as any, stateInClient('u1', 'client-a'));
      const theirs: any = await macros.ChromeScreenshot({ format: 'png', path: 'shot' } as any, stateInClient('u2', 'client-a'));

      expect(mine.data.path).toMatch(/chrome[\\/]client-a[\\/]u1[\\/]shot\.png$/);
      expect(theirs.data.path).toMatch(/chrome[\\/]client-a[\\/]u2[\\/]shot\.png$/);
    });

    it('refuses without a signed-in user in a client', async () => {
      mockSession.screenshot.mockResolvedValue({ data: Buffer.from('fakepng').toString('base64'), format: 'png', bytes: 7 });
      const result: any = await macros.ChromeScreenshot({ format: 'png' }, makeState());
      expect(result.success).toBe(false);
    });
  });

  describe('chrome_evaluate', () => {
    it('evaluates the expression and returns the value', async () => {
      mockSession.evaluate.mockResolvedValue('Test Page');

      const result = await macros.ChromeEvaluate({ expression: 'document.title' }, makeState());

      expect(result.success).toBe(true);
      expect(mockSession.evaluate).toHaveBeenCalledWith('document.title');
      expect(result.data).toEqual({ value: 'Test Page' });
    });

    it('requires an expression', async () => {
      const result = await macros.ChromeEvaluate({} as any, makeState());
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/expression is required/i);
    });
  });

  describe('console messages', () => {
    it('lists messages with their indices and applies the type filter', async () => {
      mockSession.consoleMessagesList.mockReturnValue([
        { type: 'log', text: 'one', timestamp: 1 },
        { type: 'error', text: 'boom', timestamp: 2 },
        { type: 'log', text: 'two', timestamp: 3 },
      ]);

      const result = await macros.ChromeListConsoleMessages({ type: 'error' }, makeState());

      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({ count: 1, total: 3 });
      expect((result.data as any).messages[0]).toMatchObject({ index: 1, type: 'error', text: 'boom' });
    });

    it('returns one message by index', async () => {
      mockSession.consoleMessagesList.mockReturnValue([
        { type: 'log', text: 'one', timestamp: 1 },
        { type: 'error', text: 'boom', timestamp: 2 },
      ]);

      const result = await macros.ChromeGetConsoleMessage({ index: '1' }, makeState());
      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({ index: 1, type: 'error', text: 'boom' });
    });

    it('errors for an out-of-range index', async () => {
      mockSession.consoleMessagesList.mockReturnValue([]);
      const result = await macros.ChromeGetConsoleMessage({ index: '9' }, makeState());
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/no console message at index/i);
    });
  });

  describe('network requests', () => {
    it('lists requests and filters by url substring', async () => {
      mockSession.networkRequestsList.mockReturnValue([
        { requestId: 'r1', url: 'http://localhost:3000/api/users', method: 'GET', status: 200, timestamp: 1 },
        { requestId: 'r2', url: 'http://localhost:3000/styles.css', method: 'GET', status: 200, timestamp: 2 },
      ]);

      const result = await macros.ChromeListNetworkRequests({ filter: '/api/' }, makeState());

      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({ count: 1, total: 2 });
      expect((result.data as any).requests[0]).toMatchObject({ requestId: 'r1' });
    });

    it('returns one request by id', async () => {
      mockSession.networkRequestById.mockReturnValue({
        requestId: 'r1',
        url: 'http://localhost:3000/api/users',
        method: 'POST',
        status: 201,
        timestamp: 1,
      });

      const result = await macros.ChromeGetNetworkRequest({ requestId: 'r1' }, makeState());
      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({ requestId: 'r1', status: 201 });
    });

    it('errors for an unknown requestId', async () => {
      mockSession.networkRequestById.mockReturnValue(undefined);
      const result = await macros.ChromeGetNetworkRequest({ requestId: 'nope' }, makeState());
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/no network request/i);
    });
  });

  // ── Interaction ───────────────────────────────────────────────────────────

  describe('chrome_click', () => {
    it('clicks the uid with the given button and click count', async () => {
      mockSession.click.mockResolvedValue({ x: 60, y: 40 });

      const result = await macros.ChromeClick({ uid: 'e3', button: 'right', clickCount: '2' }, makeState());

      expect(result.success).toBe(true);
      expect(mockSession.click).toHaveBeenCalledWith('e3', { button: 'right', clickCount: 2 });
      expect(result.data).toMatchObject({ uid: 'e3', x: 60, y: 40 });
    });

    it('defaults to a left single click', async () => {
      mockSession.click.mockResolvedValue({ x: 1, y: 2 });
      await macros.ChromeClick({ uid: 'e3' }, makeState());
      expect(mockSession.click).toHaveBeenCalledWith('e3', { button: 'left', clickCount: 1 });
    });

    it('requires a uid', async () => {
      const result = await macros.ChromeClick({} as any, makeState());
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/uid is required/i);
    });
  });

  describe('chrome_fill', () => {
    it('sets the value through the session', async () => {
      mockSession.fill.mockResolvedValue({ filled: true });

      const result = await macros.ChromeFill({ uid: 'e4', value: 'Ada' }, makeState());

      expect(result.success).toBe(true);
      expect(mockSession.fill).toHaveBeenCalledWith('e4', 'Ada');
      expect(result.data).toMatchObject({ uid: 'e4', filled: true });
    });

    it('reports a non-fillable element clearly', async () => {
      mockSession.fill.mockResolvedValue({ filled: false });
      const result = await macros.ChromeFill({ uid: 'e4', value: 'Ada' }, makeState());
      expect(result.success).toBe(true);
      expect(result.instructions).toMatch(/could not fill/i);
    });

    it('requires uid and value', async () => {
      const noValue = await macros.ChromeFill({ uid: 'e4' } as any, makeState());
      expect(noValue.success).toBe(false);
      expect(noValue.error).toMatch(/value is required/i);
    });
  });

  describe('chrome_type_text / hover / press_key / handle_dialog', () => {
    it('types text', async () => {
      mockSession.typeText.mockResolvedValue({ typed: 2 });
      const result = await macros.ChromeTypeText({ text: 'hi' }, makeState());
      expect(result.success).toBe(true);
      expect(mockSession.typeText).toHaveBeenCalledWith('hi');
    });

    it('hovers', async () => {
      mockSession.hover.mockResolvedValue({ x: 5, y: 6 });
      const result = await macros.ChromeHover({ uid: 'e3' }, makeState());
      expect(result.success).toBe(true);
      expect(mockSession.hover).toHaveBeenCalledWith('e3');
    });

    it('presses a key', async () => {
      mockSession.pressKey.mockResolvedValue({ key: 'Enter' });
      const result = await macros.ChromePressKey({ key: 'Enter' }, makeState());
      expect(result.success).toBe(true);
      expect(mockSession.pressKey).toHaveBeenCalledWith('Enter');
    });

    it('handles a dialog, defaulting to accept', async () => {
      mockSession.handleDialog.mockResolvedValue({ handled: true });
      const result = await macros.ChromeHandleDialog({}, makeState());
      expect(result.success).toBe(true);
      expect(mockSession.handleDialog).toHaveBeenCalledWith(true, undefined);
    });

    it('dismisses a dialog when accept="false"', async () => {
      mockSession.handleDialog.mockResolvedValue({ handled: true });
      await macros.ChromeHandleDialog({ accept: 'false' }, makeState());
      expect(mockSession.handleDialog).toHaveBeenCalledWith(false, undefined);
    });
  });

  describe('chrome_resize', () => {
    it('resizes the viewport', async () => {
      mockSession.resize.mockResolvedValue({ width: 1024, height: 768 });

      const result = await macros.ChromeResize({ width: '1024', height: '768' }, makeState());

      expect(result.success).toBe(true);
      expect(mockSession.resize).toHaveBeenCalledWith(1024, 768);
    });

    it('rejects missing dimensions', async () => {
      const result = await macros.ChromeResize({ width: '1024' } as any, makeState());
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/width and height/i);
    });
  });

  // ── Shared guardrails ─────────────────────────────────────────────────────

  describe('tab / session guardrails', () => {
    it('errors when no session is in state or props', async () => {
      const result = await macros.ChromeSnapshot({}, makeState({ vars: {} }));
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/no chrome session/i);
    });

    it('errors when no current tab is set and no tabId is passed', async () => {
      const state = makeState({ vars: { chromeSessionId: 'sess-1', chromeDeviceId: 'dev-1' } });
      const result = await macros.ChromeSnapshot({}, state);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/no current tab/i);
    });

    it('passes the explicit tabId through to the driver', async () => {
      mockSession.snapshot.mockResolvedValue({ title: 'T', url: 'U', nodeCount: 0, truncated: false, text: '' });
      await macros.ChromeSnapshot({ tabId: '77' }, makeState());
      expect(mockCdp.requireSession).toHaveBeenCalledWith('dev-1', 77);
    });

    it('touches the lease on every tab-scoped call', async () => {
      mockSession.snapshot.mockResolvedValue({ title: 'T', url: 'U', nodeCount: 0, truncated: false, text: '' });
      await macros.ChromeSnapshot({}, makeState());
      expect(mockSvc.touchSession).toHaveBeenCalledWith('sess-1');
    });
  });
});
