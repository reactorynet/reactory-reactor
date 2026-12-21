import { ChromeBridgeError } from './ChromeBridgeGateway';
import { CHROME_DEBUGGER_PROTOCOL_VERSIONS } from './protocol';

/**
 * The per-tab Chrome DevTools Protocol driver.
 *
 * One `CdpSession` owns a single tab: it attaches `chrome.debugger` through
 * the bridge extension, then answers CDP commands by calling the `cdp` relay
 * method. All tool semantics the agent needs — a ref-addressed accessibility
 * snapshot, click via `Input.dispatchMouseEvent`, console/network capture from
 * events — are implemented here, because `chrome.debugger` exposes a restricted
 * set of CDP domains (see specs §7.1) and no browser-level `Target` discovery.
 *
 * Wire note: the bridge gateway's extension-level `cdp` method returns
 * `{ result }` (the CDP command result). `cdp()` unwraps that.
 */

export type CdpSend = (method: string, params?: Record<string, unknown>) => Promise<any>;

export interface CdpSessionOptions {
  deviceId: string;
  tabId: number;
  send: CdpSend;
  maxConsoleMessages?: number;
  maxNetworkRequests?: number;
}

export interface CdpSnapshotRef {
  uid: string;
  backendDOMNodeId: number;
  role: string;
  name?: string;
}

export interface CdpSnapshot {
  /** Ref-addressed, human-readable tree. Pass a `uid` to click/fill/hover. */
  text: string;
  refs: Record<string, CdpSnapshotRef>;
  nodeCount: number;
  truncated: boolean;
  title?: string;
  url?: string;
}

export interface CdpConsoleMessage {
  type: string; // log | warning | error | info | debug | exception | …
  text: string;
  timestamp: number;
  url?: string;
}

export interface CdpNetworkRequest {
  requestId: string;
  url: string;
  method: string;
  resourceType?: string;
  status?: number;
  statusText?: string;
  mimeType?: string;
  errorText?: string;
  timestamp: number;
}

export interface CdpDialog {
  type: string; // alert | confirm | prompt | beforeunload
  message: string;
  url?: string;
  timestamp: number;
}

export interface CdpClickOptions {
  button?: 'left' | 'right' | 'middle';
  clickCount?: number;
}

export interface CdpScreenshotOptions {
  format?: 'png' | 'jpeg';
  quality?: number;
  fullPage?: boolean;
}

export interface CdpScreenshotResult {
  data: string; // base64
  format: 'png' | 'jpeg';
  bytes: number;
}

export interface CdpWaitForOptions {
  selector?: string;
  text?: string;
  urlContains?: string;
  titleContains?: string;
  expression?: string;
  timeoutMs?: number;
  intervalMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_INTERVAL_MS = 150;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sets `value` through the native prototype setter and fires the events a
 * framework (React included) listens for. Runs in the page via
 * `Runtime.callFunctionOn`. Returns whether it applied a value.
 */
const FILL_FUNCTION = `function (value) {
  var el = this;
  if (!el) return false;
  if (typeof el.focus === 'function') el.focus();
  if (el.isContentEditable) {
    el.textContent = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }
  if ('value' in el) {
    var proto = el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
    var setter = Object.getOwnPropertyDescriptor(proto, 'value');
    if (setter && setter.set) setter.set.call(el, value); else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }
  return false;
}`;

interface KeyDefinition {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
}

const KEY_DEFINITIONS: Record<string, KeyDefinition> = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
};

interface AxNode {
  nodeId?: string;
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
  value?: { value?: unknown };
  backendDOMNodeId?: number;
  childIds?: string[];
  properties?: Array<{ name?: string; value?: { value?: unknown } }>;
}

const escapeForText = (value: string): string => value.replace(/\s+/g, ' ').trim();

/**
 * One attached tab. Construct via `ChromeCdpDriver.attach()`, which enforces
 * policy and per-device tab limits; `attach()` here only speaks to the bridge.
 */
export class CdpSession {
  readonly deviceId: string;
  readonly tabId: number;

  private readonly send: CdpSend;
  private readonly maxConsoleMessages: number;
  private readonly maxNetworkRequests: number;

  private attached = false;
  private protocolVersion: string | null = null;
  private detachReason: string | null = null;

  private refs = new Map<string, CdpSnapshotRef>();
  private consoleMessages: CdpConsoleMessage[] = [];
  private networkRequests = new Map<string, CdpNetworkRequest>();
  private dialogs: CdpDialog[] = [];

  constructor(options: CdpSessionOptions) {
    this.deviceId = options.deviceId;
    this.tabId = options.tabId;
    this.send = options.send;
    this.maxConsoleMessages = options.maxConsoleMessages ?? 200;
    this.maxNetworkRequests = options.maxNetworkRequests ?? 200;
  }

  // ── attach / detach ──────────────────────────────────────────────────────

  isAttached(): boolean {
    return this.attached;
  }

  getProtocolVersion(): string | null {
    return this.protocolVersion;
  }

  getDetachReason(): string | null {
    return this.detachReason;
  }

  /**
   * Attach `chrome.debugger` to the tab and enable the domains whose events
   * this session captures.
   *
   * Protocol version fallback is a Phase 0 finding: Chrome 159 rejects the
   * documented `0.1` and requires `1.3`. We try the candidates in order and
   * only fall through on a protocol-version error — any other failure (policy,
   * missing tab, already attached) is a real error.
   */
  async attach(): Promise<{ protocolVersion: string }> {
    if (this.attached) return { protocolVersion: this.protocolVersion ?? CHROME_DEBUGGER_PROTOCOL_VERSIONS[0] };

    let lastError: unknown = null;
    let attached = false;

    for (const version of CHROME_DEBUGGER_PROTOCOL_VERSIONS) {
      try {
        await this.send('debugger.attach', { tabId: this.tabId, version });
        this.protocolVersion = version;
        this.detachReason = null;
        attached = true;
        break;
      } catch (err) {
        lastError = err;
        const message = String((err as Error)?.message ?? err);
        if (!/protocol version/i.test(message)) throw err;
      }
    }

    if (!attached) throw lastError ?? new ChromeBridgeError('INTERNAL', 'could not attach the debugger');

    this.attached = true;

    // Domains whose events feed console/network capture. Best effort: a failed
    // enable must not make the attach fail.
    for (const method of ['Runtime.enable', 'Log.enable', 'Network.enable', 'Page.enable']) {
      try {
        await this.cdp(method);
      } catch {
        /* best effort */
      }
    }

    return { protocolVersion: this.protocolVersion! };
  }

  async detach(): Promise<void> {
    if (!this.attached) return;
    try {
      await this.send('debugger.detach', { tabId: this.tabId });
    } catch {
      /* already detached (e.g. DevTools was opened on the tab) */
    }
    this.attached = false;
    this.refs.clear();
  }

  /** The extension told us the debugger detached (DevTools opened, tab closed, …). */
  markDetached(reason: string): void {
    this.attached = false;
    this.detachReason = reason;
    this.refs.clear();
  }

  // ── raw CDP ──────────────────────────────────────────────────────────────

  /** Run one CDP command on this tab and return its result. */
  async cdp<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const response = await this.send('cdp', { tabId: this.tabId, method, params });
    return (response?.result ?? response) as T;
  }

  /** Evaluate an expression in the page and return its value. */
  async evaluate<T = unknown>(expression: string, awaitPromise = true): Promise<T> {
    const result = await this.cdp<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });

    if (result?.exceptionDetails) {
      const detail =
        result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'evaluation failed';
      throw new ChromeBridgeError('INTERNAL', `evaluate: ${detail}`);
    }
    return result?.result?.value as T;
  }

  // ── navigation ───────────────────────────────────────────────────────────

  async navigate(url: string, opts: { timeoutMs?: number } = {}): Promise<{ url: string; title: string }> {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const response = await this.cdp<{ errorText?: string; frameId?: string }>('Page.navigate', { url });
    if (response?.errorText) {
      throw new ChromeBridgeError('NOT_FOUND', `navigation failed: ${response.errorText}`);
    }
    await sleep(DEFAULT_INTERVAL_MS);
    await this.waitForLoad(timeoutMs);
    return {
      url: String((await this.evaluate<string>('location.href').catch(() => url)) ?? url),
      title: String((await this.evaluate<string>('document.title').catch(() => '')) ?? ''),
    };
  }

  /** Wait until the document reaches readyState `complete`. */
  async waitForLoad(timeoutMs = DEFAULT_TIMEOUT_MS): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        const state = await this.evaluate<string>('document.readyState');
        if (state === 'complete') return;
      } catch {
        /* execution context can be replaced mid-navigation */
      }
      if (Date.now() > deadline) {
        throw new ChromeBridgeError('TIMEOUT', `page did not finish loading within ${timeoutMs}ms`);
      }
      await sleep(DEFAULT_INTERVAL_MS);
    }
  }

  // ── snapshot (ref-addressed accessibility tree) ─────────────────────────

  /**
   * Read the page's accessibility tree and return it as compact text with a
   * `uid` per node. `uid` is the handle for click/fill/hover until the next
   * snapshot.
   */
  async snapshot(opts: { maxNodes?: number } = {}): Promise<CdpSnapshot> {
    const maxNodes = Math.max(1, opts.maxNodes ?? 400);
    const tree = await this.cdp<{ nodes?: AxNode[] }>('Accessibility.getFullAXTree');
    const nodes = tree?.nodes ?? [];

    this.refs.clear();
    const refs: Record<string, CdpSnapshotRef> = {};
    const byId = new Map<string, AxNode>();
    for (const node of nodes) if (node.nodeId) byId.set(node.nodeId, node);

    const childIdsOf = (node: AxNode): string[] => node.childIds ?? [];
    const isRoot = (node: AxNode): boolean =>
      !nodes.some((other) => other !== node && childIdsOf(other).includes(node.nodeId as string));

    const lines: string[] = [];
    let counter = 0;
    let nodeCount = 0;
    let truncated = false;

    const emit = (node: AxNode, depth: number): void => {
      if (lines.length >= maxNodes) {
        truncated = true;
        return;
      }
      const children = childIdsOf(node)
        .map((id) => byId.get(id))
        .filter(Boolean) as AxNode[];
      const role = node.role?.value ?? 'generic';

      // Nodes the tree marks ignored are structural only — walk through them
      // without emitting a line so their children keep their real depth.
      if (node.ignored === true || role === 'InlineTextBox') {
        for (const child of children) emit(child, depth);
        return;
      }

      const name = escapeForText(String(node.name?.value ?? ''));
      const props: Record<string, unknown> = {};
      for (const prop of node.properties ?? []) {
        if (prop?.name) props[prop.name] = prop.value?.value;
      }

      const value = node.value?.value;
      const hasValue = value !== undefined && value !== null && value !== '';

      let uid: string | undefined;
      if (typeof node.backendDOMNodeId === 'number') {
        uid = `e${++counter}`;
        refs[uid] = {
          uid,
          backendDOMNodeId: node.backendDOMNodeId,
          role,
          ...(name ? { name } : {}),
        };
      }

      const parts: string[] = [uid ? `[${uid}] ${role}` : role];
      if (name) parts.push(JSON.stringify(name));

      if (typeof props.level === 'number' || typeof props.level === 'string') parts.push(`level=${props.level}`);
      if (props.checked !== undefined) parts.push(`checked=${String(props.checked)}`);
      if (props.disabled === true) parts.push('disabled');
      if (props.focused === true) parts.push('focused');
      if (props.expanded !== undefined) parts.push(`expanded=${String(props.expanded)}`);
      if (props.selected === true) parts.push('selected');
      if (props.required === true) parts.push('required');
      if (props.readonly === true) parts.push('readonly');
      if (props.multiline === true) parts.push('multiline');
      if (typeof props.url === 'string' && props.url) parts.push(`url=${JSON.stringify(props.url)}`);
      if (hasValue) parts.push(`value=${JSON.stringify(String(value))}`);

      lines.push(`${'  '.repeat(depth)}${parts.join(' ')}`);
      nodeCount++;
      for (const child of children) emit(child, depth + 1);
    };

    for (const root of nodes.filter(isRoot)) emit(root, 0);
    if (truncated) lines.push(`… truncated at ${maxNodes} nodes`);

    const title = String((await this.evaluate<string>('document.title').catch(() => '')) ?? '');
    const url = String((await this.evaluate<string>('location.href').catch(() => '')) ?? '');
    const header = `# ${title || '(untitled)'} — ${url}`;
    const body = lines.join('\n');

    this.refs = new Map(Object.entries(refs));
    return {
      text: [header, body].filter(Boolean).join('\n'),
      refs,
      nodeCount,
      truncated,
      title,
      url,
    };
  }

  private resolveUid(uid: string): CdpSnapshotRef {
    const ref = this.refs.get(String(uid));
    if (!ref) {
      throw new ChromeBridgeError(
        'NOT_FOUND',
        `Unknown uid "${uid}". Call chrome_snapshot to read the page again and get current uids.`,
      );
    }
    return ref;
  }

  // ── geometry helpers ─────────────────────────────────────────────────────

  private async boxCenter(backendNodeId: number): Promise<{ x: number; y: number }> {
    try {
      await this.cdp('DOM.scrollIntoViewIfNeeded', { backendNodeId });
    } catch {
      /* not fatal — the node may still have a box */
    }

    let quad: number[] | undefined;
    try {
      const box = await this.cdp<{ model?: { content?: number[]; border?: number[] } }>('DOM.getBoxModel', {
        backendNodeId,
      });
      quad = box?.model?.content ?? box?.model?.border;
    } catch {
      quad = undefined;
    }

    if (!quad || quad.length < 8) {
      throw new ChromeBridgeError('NOT_FOUND', 'element has no layout box (hidden or detached) — re-snapshot and try again');
    }

    const xs = [quad[0], quad[2], quad[4], quad[6]];
    const ys = [quad[1], quad[3], quad[5], quad[7]];
    const x = (Math.min(...xs) + Math.max(...xs)) / 2;
    const y = (Math.min(...ys) + Math.max(...ys)) / 2;
    return { x, y };
  }

  // ── interaction ──────────────────────────────────────────────────────────

  async click(uid: string, opts: CdpClickOptions = {}): Promise<{ x: number; y: number }> {
    const ref = this.resolveUid(uid);
    const { x, y } = await this.boxCenter(ref.backendDOMNodeId);
    const button = opts.button ?? 'left';
    const clickCount = opts.clickCount ?? 1;

    await this.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await this.cdp('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button,
      clickCount,
    });
    await this.cdp('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button,
      clickCount,
    });
    return { x, y };
  }

  async hover(uid: string): Promise<{ x: number; y: number }> {
    const ref = this.resolveUid(uid);
    const { x, y } = await this.boxCenter(ref.backendDOMNodeId);
    await this.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    return { x, y };
  }

  /** Set an input/textarea/select/contenteditable value and fire input/change. */
  async fill(uid: string, value: string): Promise<{ filled: boolean }> {
    const ref = this.resolveUid(uid);
    const resolved = await this.cdp<{ object?: { objectId?: string } }>('DOM.resolveNode', {
      backendNodeId: ref.backendDOMNodeId,
    });
    const objectId = resolved?.object?.objectId;
    if (!objectId) {
      throw new ChromeBridgeError('NOT_FOUND', 'could not resolve the element to set a value on');
    }

    const result = await this.cdp<{ result?: { value?: boolean }; exceptionDetails?: any }>(
      'Runtime.callFunctionOn',
      {
        objectId,
        functionDeclaration: FILL_FUNCTION,
        arguments: [{ value: String(value) }],
        returnByValue: true,
        userGesture: true,
      },
    );
    if (result?.exceptionDetails) {
      throw new ChromeBridgeError('INTERNAL', `fill failed: ${result.exceptionDetails.text ?? 'evaluation error'}`);
    }
    return { filled: result?.result?.value === true };
  }

  /** Insert text into whatever currently has focus. */
  async typeText(text: string): Promise<{ typed: number }> {
    await this.cdp('Input.insertText', { text });
    return { typed: text.length };
  }

  /** Press a named key (Enter, Tab, Escape, ArrowDown, …) or a single character. */
  async pressKey(key: string): Promise<{ key: string }> {
    const named = KEY_DEFINITIONS[key];
    let def: KeyDefinition;

    if (named) {
      def = named;
    } else if ([...key].length === 1) {
      def = { key, code: '', keyCode: key.toUpperCase().charCodeAt(0), text: key };
    } else {
      throw new ChromeBridgeError(
        'NOT_FOUND',
        `Unsupported key "${key}". Use Enter, Tab, Escape, Backspace, Delete, ArrowUp/Down/Left/Right, Home, End, PageUp, PageDown, Space, or a single character.`,
      );
    }

    await this.cdp('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      nativeVirtualKeyCode: def.keyCode,
      ...(def.text ? { text: def.text } : {}),
    });
    await this.cdp('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      nativeVirtualKeyCode: def.keyCode,
    });
    return { key: def.key };
  }

  /** Accept or dismiss the page's open JavaScript dialog (if any). */
  async handleDialog(accept: boolean, promptText?: string): Promise<{ handled: boolean }> {
    try {
      await this.cdp('Page.handleJavaScriptDialog', {
        accept,
        ...(promptText !== undefined ? { promptText } : {}),
      });
      return { handled: true };
    } catch (err) {
      throw new ChromeBridgeError('NOT_FOUND', `no open dialog to handle: ${(err as Error)?.message}`);
    }
  }

  // ── waiting ──────────────────────────────────────────────────────────────

  /**
   * Poll until a condition holds. At least one of selector/text/urlContains/
   * titleContains/expression is required.
   */
  async waitFor(options: CdpWaitForOptions = {}): Promise<{ elapsedMs: number }> {
    const parts: string[] = [];

    if (options.selector) {
      parts.push(`Boolean(document.querySelector(${JSON.stringify(options.selector)}))`);
    }
    if (options.text) {
      parts.push(
        `(document.body ? document.body.innerText.includes(${JSON.stringify(options.text)}) : false)`,
      );
    }
    if (options.urlContains) {
      parts.push(`location.href.includes(${JSON.stringify(options.urlContains)})`);
    }
    if (options.titleContains) {
      parts.push(`document.title.includes(${JSON.stringify(options.titleContains)})`);
    }
    if (options.expression) parts.push(`(${options.expression})`);

    if (parts.length === 0) {
      throw new ChromeBridgeError('INTERNAL', 'wait_for needs at least one of selector, text, urlContains, titleContains, expression');
    }

    const expression = parts.join(' && ');
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    const started = Date.now();
    const deadline = started + timeoutMs;

    for (;;) {
      try {
        const ok = await this.evaluate<boolean>(`Boolean(${expression})`);
        if (ok) return { elapsedMs: Date.now() - started };
      } catch {
        /* document may be navigating — keep polling */
      }
      if (Date.now() > deadline) {
        throw new ChromeBridgeError(
          'TIMEOUT',
          `wait_for timed out after ${timeoutMs}ms (${JSON.stringify(options)})`,
        );
      }
      await sleep(intervalMs);
    }
  }

  // ── capture ──────────────────────────────────────────────────────────────

  async screenshot(opts: CdpScreenshotOptions = {}): Promise<CdpScreenshotResult> {
    const format = opts.format ?? 'png';
    const params: Record<string, unknown> = { format };
    if (format === 'jpeg' && opts.quality !== undefined) params.quality = opts.quality;

    if (opts.fullPage) {
      const metrics = await this.cdp<{ cssContentSize?: { width: number; height: number }; contentSize?: { width: number; height: number } }>(
        'Page.getLayoutMetrics',
      );
      const size = metrics?.cssContentSize ?? metrics?.contentSize;
      if (size) {
        params.clip = { x: 0, y: 0, width: size.width, height: size.height, scale: 1 };
        params.captureBeyondViewport = true;
      }
    }

    const shot = await this.cdp<{ data?: string }>('Page.captureScreenshot', params);
    const data = shot?.data ?? '';
    return {
      data,
      format,
      bytes: Math.floor((data.length * 3) / 4),
    };
  }

  async resize(width: number, height: number): Promise<{ width: number; height: number }> {
    await this.cdp('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    return { width, height };
  }

  // ── observed events ──────────────────────────────────────────────────────

  consoleMessagesList(): CdpConsoleMessage[] {
    return [...this.consoleMessages];
  }

  clearConsoleMessages(): void {
    this.consoleMessages = [];
  }

  networkRequestsList(): CdpNetworkRequest[] {
    return [...this.networkRequests.values()].sort((a, b) => a.timestamp - b.timestamp);
  }

  networkRequestById(requestId: string): CdpNetworkRequest | undefined {
    return this.networkRequests.get(requestId);
  }

  clearNetworkRequests(): void {
    this.networkRequests.clear();
  }

  dialogsList(): CdpDialog[] {
    return [...this.dialogs];
  }

  /** Feed one CDP event from the bridge (`cdp.event`) into this session's buffers. */
  handleCdpEvent(method: string, params: Record<string, unknown> = {}): void {
    const p = params as any;

    switch (method) {
      case 'Runtime.consoleAPICalled': {
        const args: any[] = Array.isArray(p.args) ? p.args : [];
        const text = args
          .map((arg) => {
            if (arg === null || arg === undefined) return String(arg);
            if (arg.value !== undefined) return typeof arg.value === 'string' ? arg.value : JSON.stringify(arg.value);
            return arg.description ?? arg.type ?? '';
          })
          .join(' ');
        this.pushConsole({
          type: String(p.type ?? 'log'),
          text,
          timestamp: Date.now(),
        });
        return;
      }

      case 'Runtime.exceptionThrown': {
        const details = p.exceptionDetails ?? {};
        const text =
          details.exception?.description ?? details.text ?? 'Uncaught exception';
        this.pushConsole({
          type: 'exception',
          text: String(text),
          timestamp: Date.now(),
          url: details.url ? String(details.url) : undefined,
        });
        return;
      }

      case 'Log.entryAdded': {
        const entry = p.entry ?? {};
        this.pushConsole({
          type: String(entry.level ?? 'log'),
          text: String(entry.text ?? ''),
          timestamp: Date.now(),
          url: entry.url ? String(entry.url) : undefined,
        });
        return;
      }

      case 'Network.requestWillBeSent': {
        const requestId = String(p.requestId ?? '');
        if (!requestId) return;
        const request = p.request ?? {};
        this.putNetwork({
          requestId,
          url: String(request.url ?? ''),
          method: String(request.method ?? 'GET'),
          resourceType: p.type ? String(p.type) : undefined,
          timestamp: Date.now(),
        });
        return;
      }

      case 'Network.responseReceived': {
        const requestId = String(p.requestId ?? '');
        if (!requestId) return;
        const response = p.response ?? {};
        const existing = this.networkRequests.get(requestId) ?? {
          requestId,
          url: String(response.url ?? ''),
          method: 'GET',
          timestamp: Date.now(),
        };
        this.putNetwork({
          ...existing,
          status: typeof response.status === 'number' ? response.status : existing.status,
          statusText: response.statusText ? String(response.statusText) : existing.statusText,
          mimeType: response.mimeType ? String(response.mimeType) : existing.mimeType,
        });
        return;
      }

      case 'Network.loadingFailed': {
        const requestId = String(p.requestId ?? '');
        if (!requestId) return;
        const existing = this.networkRequests.get(requestId) ?? {
          requestId,
          url: '',
          method: 'GET',
          timestamp: Date.now(),
        };
        this.putNetwork({ ...existing, errorText: String(p.errorText ?? 'failed') });
        return;
      }

      case 'Page.javascriptDialogOpening': {
        this.dialogs.push({
          type: String(p.type ?? 'alert'),
          message: String(p.message ?? ''),
          url: p.url ? String(p.url) : undefined,
          timestamp: Date.now(),
        });
        if (this.dialogs.length > 50) this.dialogs.shift();
        return;
      }

      default:
        return;
    }
  }

  private pushConsole(message: CdpConsoleMessage): void {
    this.consoleMessages.push(message);
    if (this.consoleMessages.length > this.maxConsoleMessages) {
      this.consoleMessages.splice(0, this.consoleMessages.length - this.maxConsoleMessages);
    }
  }

  private putNetwork(request: CdpNetworkRequest): void {
    // Re-insert so Map order tracks the newest update; trim from the front.
    this.networkRequests.delete(request.requestId);
    this.networkRequests.set(request.requestId, request);
    while (this.networkRequests.size > this.maxNetworkRequests) {
      const first = this.networkRequests.keys().next().value;
      if (first === undefined) break;
      this.networkRequests.delete(first);
    }
  }
}
