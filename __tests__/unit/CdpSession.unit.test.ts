import { describe, it, expect, jest } from '@jest/globals';

jest.mock('@reactory/server-core/logging', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { CdpSession } from '../../services/chrome/CdpSession';

// ── a fake bridge: answers extension-level commands ────────────────────────

type CdpHandler = (params: any) => any;

function makeBridge() {
  const calls: Array<{ method: string; params: any }> = [];
  const cdpHandlers = new Map<string, CdpHandler>();
  let attachAttempts = 0;

  const send = jest.fn(async (method: string, params: any = {}) => {
    calls.push({ method, params });

    if (method === 'debugger.attach') {
      attachAttempts++;
      return { attached: params.tabId, version: params.version };
    }
    if (method === 'debugger.detach') return { detached: params.tabId };
    if (method === 'cdp') {
      const handler = cdpHandlers.get(params.method);
      return { result: handler ? handler(params.params ?? {}) : {} };
    }
    throw new Error(`unexpected extension method: ${method}`);
  });

  return {
    send,
    calls,
    onCdp: (method: string, handler: CdpHandler) => cdpHandlers.set(method, handler),
    cdpCallsFor: (cdpMethod: string) =>
      calls.filter((call) => call.method === 'cdp' && call.params.method === cdpMethod),
    getAttachAttempts: () => attachAttempts,
  };
}

/** Answers the evaluations every session method makes (readyState/title/href). */
function installPage(bridge: ReturnType<typeof makeBridge>, values: { title?: string; url?: string } = {}) {
  bridge.onCdp('Runtime.evaluate', (params) => {
    if (params.expression === 'document.readyState') return { result: { type: 'string', value: 'complete' } };
    if (params.expression === 'location.href') {
      return { result: { type: 'string', value: values.url ?? 'http://localhost:3000/' } };
    }
    if (params.expression === 'document.title') {
      return { result: { type: 'string', value: values.title ?? 'Test Page' } };
    }
    return { result: { type: 'boolean', value: true } };
  });
}

const AX_TREE = {
  nodes: [
    {
      nodeId: '1',
      ignored: false,
      role: { value: 'RootWebArea' },
      name: { value: 'Bridge Spike Page' },
      backendDOMNodeId: 10,
      childIds: ['2', '3', '4'],
    },
    {
      nodeId: '2',
      ignored: false,
      role: { value: 'heading' },
      name: { value: 'Bridge Spike Page' },
      backendDOMNodeId: 11,
      properties: [{ name: 'level', value: { value: 1 } }],
    },
    {
      nodeId: '3',
      ignored: false,
      role: { value: 'button' },
      name: { value: 'Click me' },
      backendDOMNodeId: 12,
      properties: [{ name: 'focusable', value: { value: true } }],
    },
    { nodeId: '4', ignored: true, role: { value: 'generic' }, name: { value: '' }, childIds: ['5'] },
    {
      nodeId: '5',
      ignored: false,
      role: { value: 'textbox' },
      name: { value: 'Name' },
      backendDOMNodeId: 13,
      value: { value: 'initial' },
    },
  ],
};

const makeSession = (bridge = makeBridge()) => ({
  bridge,
  session: new CdpSession({ deviceId: 'device-1', tabId: 42, send: bridge.send as any }),
});

// ── attach / detach ────────────────────────────────────────────────────────

describe('CdpSession — attach', () => {
  it('falls back through protocol versions until one is accepted', async () => {
    const bridge = makeBridge();
    let attempt = 0;
    // first version (1.3) rejected as unsupported; second succeeds
    bridge.send.mockImplementation(async (method: string, params: any = {}) => {
      bridge.calls.push({ method, params });
      if (method === 'debugger.attach') {
        attempt++;
        if (attempt === 1) throw new Error(`Requested protocol version is not supported: ${params.version}.`);
        return { attached: params.tabId, version: params.version };
      }
      return { result: {} };
    });

    const session = new CdpSession({ deviceId: 'device-1', tabId: 42, send: bridge.send as any });
    const { protocolVersion } = await session.attach();

    expect(protocolVersion).toBe('1.2');
    expect(session.isAttached()).toBe(true);
    const attachCalls = bridge.calls.filter((c) => c.method === 'debugger.attach');
    expect(attachCalls.map((c) => c.params.version)).toEqual(['1.3', '1.2']);
  });

  it('does not fall through on a non-version attach error', async () => {
    const bridge = makeBridge();
    bridge.send.mockImplementation(async (method: string) => {
      if (method === 'debugger.attach') throw new Error('refusing to attach to scheme: chrome://');
      return { result: {} };
    });

    const session = new CdpSession({ deviceId: 'device-1', tabId: 42, send: bridge.send as any });
    await expect(session.attach()).rejects.toThrow(/refusing to attach/);
    expect(session.isAttached()).toBe(false);
    expect(bridge.send).toHaveBeenCalledTimes(1);
  });

  it('enables Runtime/Log/Network/Page after attaching', async () => {
    const bridge = makeBridge();
    const { session } = makeSession(bridge);
    await session.attach();

    const enabled = bridge.calls
      .filter((c) => c.method === 'cdp' && /\.enable$/.test(c.params.method))
      .map((c) => c.params.method)
      .sort();
    expect(enabled).toEqual(['Log.enable', 'Network.enable', 'Page.enable', 'Runtime.enable']);
  });

  it('attach is idempotent', async () => {
    const bridge = makeBridge();
    const { session } = makeSession(bridge);
    await session.attach();
    await session.attach();
    expect(bridge.getAttachAttempts()).toBe(1);
  });

  it('detach calls debugger.detach and marks the session detached', async () => {
    const bridge = makeBridge();
    const { session } = makeSession(bridge);
    await session.attach();
    await session.detach();

    expect(session.isAttached()).toBe(false);
    expect(bridge.calls.some((c) => c.method === 'debugger.detach' && c.params.tabId === 42)).toBe(true);
  });

  it('detach swallows a failing debugger.detach (already detached)', async () => {
    const bridge = makeBridge();
    const { session } = makeSession(bridge);
    await session.attach();
    bridge.send.mockImplementation(async (method: string) => {
      if (method === 'debugger.detach') throw new Error('Debugger is not attached');
      return { result: {} };
    });

    await expect(session.detach()).resolves.toBeUndefined();
    expect(session.isAttached()).toBe(false);
  });

  it('markDetached clears attached state and refs', async () => {
    const bridge = makeBridge();
    installPage(bridge);
    bridge.onCdp('Accessibility.getFullAXTree', () => AX_TREE);
    const { session } = makeSession(bridge);
    await session.attach();
    await session.snapshot();

    session.markDetached('target_closed');
    expect(session.isAttached()).toBe(false);
    expect(session.getDetachReason()).toBe('target_closed');
    await expect(session.click('e1')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

// ── raw cdp + evaluate ─────────────────────────────────────────────────────

describe('CdpSession — cdp and evaluate', () => {
  it('unwraps the extension { result } envelope', async () => {
    const bridge = makeBridge();
    bridge.onCdp('Runtime.evaluate', () => ({ result: { type: 'number', value: 7 } }));
    const { session } = makeSession(bridge);

    const value = await session.evaluate<number>('3 + 4');
    expect(value).toBe(7);
    const call = bridge.cdpCallsFor('Runtime.evaluate')[0];
    expect(call.params).toMatchObject({ tabId: 42, method: 'Runtime.evaluate' });
    expect(call.params.params).toMatchObject({ expression: '3 + 4', returnByValue: true });
  });

  it('throws when the evaluation raises an exception', async () => {
    const bridge = makeBridge();
    bridge.onCdp('Runtime.evaluate', () => ({
      result: { type: 'object' },
      exceptionDetails: { text: 'Uncaught', exception: { description: 'ReferenceError: x is not defined' } },
    }));
    const { session } = makeSession(bridge);

    await expect(session.evaluate('x')).rejects.toThrow(/ReferenceError: x is not defined/);
  });
});

// ── navigate ───────────────────────────────────────────────────────────────

describe('CdpSession — navigate', () => {
  it('navigates and waits for readyState complete', async () => {
    const bridge = makeBridge();
    installPage(bridge, { title: 'After', url: 'http://localhost:3000/after' });
    let navigatedTo = '';
    bridge.onCdp('Page.navigate', (params) => {
      navigatedTo = params.url;
      return { frameId: 'frame-1' };
    });
    const { session } = makeSession(bridge);

    const result = await session.navigate('http://localhost:3000/after');
    expect(navigatedTo).toBe('http://localhost:3000/after');
    expect(result).toEqual({ url: 'http://localhost:3000/after', title: 'After' });
  });

  it('throws NOT_FOUND when Page.navigate reports errorText', async () => {
    const bridge = makeBridge();
    bridge.onCdp('Page.navigate', () => ({ errorText: 'net::ERR_NAME_NOT_RESOLVED' }));
    const { session } = makeSession(bridge);

    await expect(session.navigate('http://nope.invalid')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('waitForLoad times out when the document never completes', async () => {
    const bridge = makeBridge();
    bridge.onCdp('Runtime.evaluate', () => ({ result: { type: 'string', value: 'loading' } }));
    const { session } = makeSession(bridge);

    await expect(session.waitForLoad(40)).rejects.toMatchObject({ code: 'TIMEOUT' });
  });
});

// ── snapshot ───────────────────────────────────────────────────────────────

describe('CdpSession — snapshot', () => {
  it('builds a ref-addressed tree from the accessibility nodes', async () => {
    const bridge = makeBridge();
    installPage(bridge, { title: 'Bridge Spike Page', url: 'http://127.0.0.1:18778/test.html' });
    bridge.onCdp('Accessibility.getFullAXTree', () => AX_TREE);
    const { session } = makeSession(bridge);

    const snap = await session.snapshot();

    expect(snap.nodeCount).toBe(4); // root, heading, button, textbox; the ignored generic is skipped
    expect(snap.truncated).toBe(false);

    expect(snap.text).toContain('# Bridge Spike Page — http://127.0.0.1:18778/test.html');
    expect(snap.text).toContain('[e1] RootWebArea "Bridge Spike Page"');
    expect(snap.text).toContain('  [e2] heading "Bridge Spike Page" level=1');
    expect(snap.text).toContain('  [e3] button "Click me"');
    expect(snap.text).toContain('  [e4] textbox "Name" value="initial"');

    expect(Object.keys(snap.refs)).toEqual(['e1', 'e2', 'e3', 'e4']);
    expect(snap.refs.e1.backendDOMNodeId).toBe(10);
    expect(snap.refs.e4).toMatchObject({ role: 'textbox', name: 'Name', backendDOMNodeId: 13 });
  });

  it('truncates at maxNodes', async () => {
    const bridge = makeBridge();
    installPage(bridge);
    bridge.onCdp('Accessibility.getFullAXTree', () => AX_TREE);
    const { session } = makeSession(bridge);

    const snap = await session.snapshot({ maxNodes: 2 });
    expect(snap.truncated).toBe(true);
    expect(snap.text).toContain('truncated at 2 nodes');
    expect(snap.nodeCount).toBeLessThanOrEqual(2);
  });

  it('replaces refs on the next snapshot', async () => {
    const bridge = makeBridge();
    installPage(bridge);
    bridge.onCdp('Accessibility.getFullAXTree', () => AX_TREE);
    const { session } = makeSession(bridge);
    await session.snapshot();

    // now a page with no backend ids at all
    bridge.onCdp('Accessibility.getFullAXTree', () => ({
      nodes: [{ nodeId: '1', ignored: false, role: { value: 'RootWebArea' }, name: { value: 'Other' } }],
    }));
    const snap2 = await session.snapshot();
    expect(Object.keys(snap2.refs)).toEqual([]);
    await expect(session.click('e1')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

// ── interaction ────────────────────────────────────────────────────────────

describe('CdpSession — interaction', () => {
  async function pageWithSnapshot() {
    const bridge = makeBridge();
    installPage(bridge);
    bridge.onCdp('Accessibility.getFullAXTree', () => AX_TREE);
    bridge.onCdp('DOM.getBoxModel', () => ({
      model: { content: [10, 20, 110, 20, 110, 60, 10, 60] },
    }));
    const { session } = makeSession(bridge);
    await session.snapshot();
    return { bridge, session };
  }

  it('click dispatches mouseMoved, mousePressed, mouseReleased at the box centre', async () => {
    const { bridge, session } = await pageWithSnapshot();
    const result = await session.click('e3'); // button, backend 12

    expect(result).toEqual({ x: 60, y: 40 });
    const scroll = bridge.cdpCallsFor('DOM.scrollIntoViewIfNeeded');
    expect(scroll[0].params.params).toEqual({ backendNodeId: 12 });

    const events = bridge.cdpCallsFor('Input.dispatchMouseEvent').map((c) => c.params.params);
    expect(events.map((e) => e.type)).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
    expect(events[1]).toMatchObject({ x: 60, y: 40, button: 'left', clickCount: 1 });
  });

  it('click rejects an unknown uid with a hint to re-snapshot', async () => {
    const { session } = await pageWithSnapshot();
    await expect(session.click('e999')).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: expect.stringContaining('chrome_snapshot'),
    });
  });

  it('click fails cleanly when the element has no layout box', async () => {
    const bridge = makeBridge();
    installPage(bridge);
    bridge.onCdp('Accessibility.getFullAXTree', () => AX_TREE);
    bridge.onCdp('DOM.getBoxModel', () => {
      throw new Error('No node with given id found');
    });
    const { session } = makeSession(bridge);
    await session.snapshot();

    await expect(session.click('e3')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('hover sends only mouseMoved', async () => {
    const { bridge, session } = await pageWithSnapshot();
    await session.hover('e3');
    const events = bridge.cdpCallsFor('Input.dispatchMouseEvent').map((c) => c.params.params);
    expect(events.map((e) => e.type)).toEqual(['mouseMoved']);
  });

  it('fill resolves the node and calls the native-setter function', async () => {
    const { bridge, session } = await pageWithSnapshot();
    bridge.onCdp('DOM.resolveNode', (params) => {
      expect(params.backendNodeId).toBe(12);
      return { object: { objectId: 'obj-e3' } };
    });
    bridge.onCdp('Runtime.callFunctionOn', () => ({ result: { type: 'boolean', value: true } }));

    const result = await session.fill('e3', 'hello');
    expect(result).toEqual({ filled: true });

    const call = bridge.cdpCallsFor('Runtime.callFunctionOn')[0].params.params;
    expect(call.objectId).toBe('obj-e3');
    expect(call.arguments).toEqual([{ value: 'hello' }]);
    expect(call.returnByValue).toBe(true);
    expect(call.functionDeclaration).toContain('HTMLInputElement');
  });

  it('fill reports false when the element takes no value', async () => {
    const { bridge, session } = await pageWithSnapshot();
    bridge.onCdp('DOM.resolveNode', () => ({ object: { objectId: 'obj-e3' } }));
    bridge.onCdp('Runtime.callFunctionOn', () => ({ result: { type: 'boolean', value: false } }));
    await expect(session.fill('e3', 'x')).resolves.toEqual({ filled: false });
  });

  it('typeText uses Input.insertText', async () => {
    const { bridge, session } = await pageWithSnapshot();
    await expect(session.typeText('hi')).resolves.toEqual({ typed: 2 });
    const call = bridge.cdpCallsFor('Input.insertText')[0].params.params;
    expect(call).toEqual({ text: 'hi' });
  });

  it('pressKey dispatches keyDown + keyUp with the right key codes', async () => {
    const { bridge, session } = await pageWithSnapshot();
    await session.pressKey('Enter');

    const events = bridge.cdpCallsFor('Input.dispatchKeyEvent').map((c) => c.params.params);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      type: 'keyDown',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      text: '\r',
    });
    expect(events[1]).toMatchObject({ type: 'keyUp', key: 'Enter', windowsVirtualKeyCode: 13 });
  });

  it('pressKey accepts a single character and rejects unknown names', async () => {
    const { session } = await pageWithSnapshot();
    await expect(session.pressKey('a')).resolves.toEqual({ key: 'a' });
    await expect(session.pressKey('NotAKey')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('handleDialog sends Page.handleJavaScriptDialog', async () => {
    const { bridge, session } = await pageWithSnapshot();
    await expect(session.handleDialog(true)).resolves.toEqual({ handled: true });
    const call = bridge.cdpCallsFor('Page.handleJavaScriptDialog')[0].params.params;
    expect(call).toEqual({ accept: true });
  });
});

// ── waitFor ────────────────────────────────────────────────────────────────

describe('CdpSession — waitFor', () => {
  it('polls until the condition is true', async () => {
    const bridge = makeBridge();
    let attempts = 0;
    bridge.onCdp('Runtime.evaluate', () => {
      attempts++;
      return { result: { type: 'boolean', value: attempts >= 2 } };
    });
    const { session } = makeSession(bridge);

    const result = await session.waitFor({ selector: '#app', intervalMs: 5, timeoutMs: 500 });
    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(typeof result.elapsedMs).toBe('number');
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  it('throws TIMEOUT when the condition never holds', async () => {
    const bridge = makeBridge();
    bridge.onCdp('Runtime.evaluate', () => ({ result: { type: 'boolean', value: false } }));
    const { session } = makeSession(bridge);

    await expect(session.waitFor({ text: 'never', intervalMs: 5, timeoutMs: 40 })).rejects.toMatchObject({
      code: 'TIMEOUT',
    });
  });

  it('requires at least one condition', async () => {
    const { session } = makeSession();
    await expect(session.waitFor({})).rejects.toMatchObject({ code: 'INTERNAL' });
  });

  it('combines several conditions into one expression', async () => {
    const bridge = makeBridge();
    let lastExpression = '';
    bridge.onCdp('Runtime.evaluate', (params) => {
      lastExpression = params.expression;
      return { result: { type: 'boolean', value: true } };
    });
    const { session } = makeSession(bridge);

    await session.waitFor({ selector: '#app', text: 'Ready', urlContains: '/dashboard', timeoutMs: 200 });
    expect(lastExpression).toContain('document.querySelector("#app")');
    expect(lastExpression).toContain('includes("Ready")');
    expect(lastExpression).toContain('includes("/dashboard")');
  });
});

// ── capture / resize ───────────────────────────────────────────────────────

describe('CdpSession — screenshot and resize', () => {
  it('screenshots and reports the decoded byte estimate', async () => {
    const bridge = makeBridge();
    bridge.onCdp('Page.captureScreenshot', () => ({ data: 'AAAA' }));
    const { session } = makeSession(bridge);

    const shot = await session.screenshot();
    expect(shot).toEqual({ data: 'AAAA', format: 'png', bytes: 3 });
    expect(bridge.cdpCallsFor('Page.captureScreenshot')[0].params.params).toEqual({ format: 'png' });
  });

  it('fullPage screenshot clips to the content size', async () => {
    const bridge = makeBridge();
    bridge.onCdp('Page.getLayoutMetrics', () => ({
      cssContentSize: { width: 1280, height: 2400 },
    }));
    bridge.onCdp('Page.captureScreenshot', () => ({ data: 'AAAA' }));
    const { session } = makeSession(bridge);

    await session.screenshot({ fullPage: true, format: 'jpeg', quality: 70 });
    const params = bridge.cdpCallsFor('Page.captureScreenshot')[0].params.params;
    expect(params).toMatchObject({
      format: 'jpeg',
      quality: 70,
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: 1280, height: 2400, scale: 1 },
    });
  });

  it('resize sets device metrics', async () => {
    const bridge = makeBridge();
    const { session } = makeSession(bridge);
    await expect(session.resize(1024, 768)).resolves.toEqual({ width: 1024, height: 768 });
    expect(bridge.cdpCallsFor('Emulation.setDeviceMetricsOverride')[0].params.params).toMatchObject({
      width: 1024,
      height: 768,
      deviceScaleFactor: 1,
      mobile: false,
    });
  });
});

// ── event capture ──────────────────────────────────────────────────────────

describe('CdpSession — event capture', () => {
  it('captures console messages and exceptions', () => {
    const { session } = makeSession();

    session.handleCdpEvent('Runtime.consoleAPICalled', {
      type: 'log',
      args: [{ type: 'string', value: 'hello' }, { type: 'number', value: 42 }],
    });
    session.handleCdpEvent('Runtime.exceptionThrown', {
      exceptionDetails: { text: 'Uncaught', exception: { description: 'TypeError: boom' }, url: 'http://x/app.js' },
    });
    session.handleCdpEvent('Log.entryAdded', { entry: { level: 'error', text: 'Failed to load', url: 'http://x/a' } });

    const messages = session.consoleMessagesList();
    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({ type: 'log', text: 'hello 42' });
    expect(messages[1]).toMatchObject({ type: 'exception', text: 'TypeError: boom' });
    expect(messages[2]).toMatchObject({ type: 'error', text: 'Failed to load' });
  });

  it('captures a network request and pairs the response', () => {
    const { session } = makeSession();

    session.handleCdpEvent('Network.requestWillBeSent', {
      requestId: 'req-1',
      request: { url: 'http://localhost/api/x', method: 'POST' },
      type: 'XHR',
    });
    session.handleCdpEvent('Network.responseReceived', {
      requestId: 'req-1',
      response: { url: 'http://localhost/api/x', status: 201, statusText: 'Created', mimeType: 'application/json' },
    });

    const requests = session.networkRequestsList();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      requestId: 'req-1',
      url: 'http://localhost/api/x',
      method: 'POST',
      status: 201,
      statusText: 'Created',
      mimeType: 'application/json',
    });
    expect(session.networkRequestById('req-1')?.status).toBe(201);
  });

  it('records a failed network request', () => {
    const { session } = makeSession();
    session.handleCdpEvent('Network.requestWillBeSent', {
      requestId: 'req-2',
      request: { url: 'http://localhost/api/y', method: 'GET' },
    });
    session.handleCdpEvent('Network.loadingFailed', { requestId: 'req-2', errorText: 'net::ERR_FAILED' });

    expect(session.networkRequestById('req-2')?.errorText).toBe('net::ERR_FAILED');
  });

  it('records JavaScript dialogs', () => {
    const { session } = makeSession();
    session.handleCdpEvent('Page.javascriptDialogOpening', {
      type: 'confirm',
      message: 'Are you sure?',
      url: 'http://localhost/x',
    });
    expect(session.dialogsList()).toHaveLength(1);
    expect(session.dialogsList()[0]).toMatchObject({ type: 'confirm', message: 'Are you sure?' });
  });

  it('bounds the console buffer', () => {
    const bridge = makeBridge();
    const session = new CdpSession({ deviceId: 'device-1', tabId: 7, send: bridge.send as any, maxConsoleMessages: 3 });
    for (let i = 0; i < 10; i++) {
      session.handleCdpEvent('Runtime.consoleAPICalled', { type: 'log', args: [{ value: String(i) }] });
    }
    const messages = session.consoleMessagesList();
    expect(messages).toHaveLength(3);
    expect(messages[0].text).toBe('7');
    expect(messages[2].text).toBe('9');
  });

  it('ignores unknown events', () => {
    const { session } = makeSession();
    expect(() => session.handleCdpEvent('Some.unknownEvent', { a: 1 })).not.toThrow();
  });
});
