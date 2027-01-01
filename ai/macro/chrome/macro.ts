import fs from 'fs';
import path from 'path';
import { confineToFolder } from '../fs/workflowTreeGuard';
import { safeCDNUrl } from '@reactory/server-core/utils/url/safeUrl';
import {
  ChatState,
  Macro,
  MacroComponentDefinition,
} from '@reactory/server-modules/reactory-reactor/ai/openai/types/chat';
import type ReactorChromeBridgeService from '@reactory/server-modules/reactory-reactor/services/chrome/ReactorChromeBridgeService';
import type { ChromeCdpDriver } from '@reactory/server-modules/reactory-reactor/services/chrome/ChromeCdpDriver';
import type { CdpSession } from '@reactory/server-modules/reactory-reactor/services/chrome/CdpSession';
import type { ChromeBridgeLease } from '@reactory/server-modules/reactory-reactor/services/chrome/protocol';
import {
  ChromeMacroResult,
  ListDevicesProps,
  OpenSessionProps,
  CloseSessionProps,
  ListSessionsProps,
  SessionInfoProps,
  ListPagesProps,
  NewPageProps,
  SelectPageProps,
  ClosePageProps,
  NavigateProps,
  WaitForProps,
  SnapshotProps,
  ScreenshotProps,
  EvaluateProps,
  ConsoleListProps,
  ConsoleMessageProps,
  NetworkListProps,
  NetworkRequestProps,
  ClickProps,
  FillProps,
  TypeTextProps,
  HoverProps,
  PressKeyProps,
  HandleDialogProps,
  ResizeProps,
} from './types';

/**
 * `chrome_*` — the Chrome Browser Bridge macro family.
 *
 * These tools drive a real Chrome that the user paired through the MV3 bridge
 * extension (see `docs`/spec: workspace/specs/chrome-agent-toolkit-scope-and-plan.md).
 * The extension relays CDP through `chrome.debugger`; the server side is
 * `ReactorChromeBridgeService` + its `cdp` driver (`ChromeCdpDriver`/`CdpSession`).
 *
 * Session model
 * ─────────────
 *   chrome_list_devices → deviceId
 *   chrome_open_session  → lease, stored in state.vars.chromeSessionId
 *   chrome_list_pages    → tabs
 *   chrome_select_page   → attach the debugger to a tab; state.vars.chromeTabId
 *   chrome_snapshot      → text + uids for chrome_click / chrome_fill / chrome_hover
 *   chrome_close_session → detach everything, release the lease
 *
 * Every macro accepts `sessionId` (defaults to state.vars.chromeSessionId) and
 * the tab-scoped ones accept `tabId` (defaults to state.vars.chromeTabId).
 */

const SERVICE_FQN = 'reactor.ReactorChromeBridgeService@1.0.0';

// ── small parsing helpers ──────────────────────────────────

function parseOptionalInt(value: string | undefined): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseIntOr(value: string | undefined, fallback: number): number {
  const parsed = parseOptionalInt(value);
  return parsed === undefined ? fallback : parsed;
}

// ── service + state resolution ─────────────────────────────

function getChromeService(state: ChatState): ReactorChromeBridgeService {
  const svc = state.context?.getService<ReactorChromeBridgeService>(SERVICE_FQN);
  if (!svc) {
    throw new Error(
      'ReactorChromeBridgeService is not available. Ensure the reactory-reactor module is loaded and the Chrome bridge gateway is attached.',
    );
  }
  return svc;
}

/**
 * The caller's user id, as the hex string the device records are keyed on.
 *
 * `state.user` is the conversation's `user` field, which mongoose hands us as
 * an ObjectId. An ObjectId has an `.id` getter that returns a **Buffer** —
 * `String(objectId.id)` is binary, not the hex id — so every owner lookup
 * matched nothing (chrome_list_devices returned 0 devices). Use
 * `toHexString()`/`toString()` on the id, and keep accepting a plain
 * `{ id }` / `{ _id }` object or a string (older chat states / unit tests).
 */
function resolveUserId(state: ChatState): string {
  const user = state.user as any;
  if (!user) {
    throw new Error('Chrome bridge tools need an authenticated user; there is no user on the chat state.');
  }

  let raw: any =
    typeof user === 'string' || typeof user.toHexString === 'function'
      ? user
      : (user._id ?? user.id);
  if (raw && typeof raw.toHexString === 'function') raw = raw.toHexString();

  const id = raw === undefined || raw === null ? '' : String(raw);
  if (!id) {
    throw new Error('Chrome bridge tools need an authenticated user; there is no user on the chat state.');
  }
  return id;
}

function ensureVars(state: ChatState): Record<string, unknown> {
  if (!state.vars) (state as any).vars = {};
  return state.vars as Record<string, unknown>;
}

function resolveSessionId(explicit: string | undefined, state: ChatState): string {
  const id = explicit || (state.vars?.chromeSessionId as string | undefined);
  if (!id) {
    throw new Error(
      'No Chrome session. Call chrome_open_session first (chrome_list_devices lists the paired devices).',
    );
  }
  return id;
}

function currentTabId(state: ChatState): number | undefined {
  const raw = state.vars?.chromeTabId;
  if (raw === undefined || raw === null || raw === '') return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

interface ChromeSessionContext {
  svc: ReactorChromeBridgeService;
  sessionId: string;
  lease: ChromeBridgeLease;
  deviceId: string;
  cdp: ChromeCdpDriver;
}

function sessionContext(state: ChatState, explicitSessionId?: string): ChromeSessionContext {
  const svc = getChromeService(state);
  const sessionId = resolveSessionId(explicitSessionId, state);
  const lease = svc.getSession(sessionId);
  if (!lease) {
    throw new Error(
      `Chrome session "${sessionId}" is not open (it may have expired). Call chrome_open_session to start a new one.`,
    );
  }
  svc.touchSession(sessionId);
  return { svc, sessionId, lease, deviceId: lease.deviceId, cdp: svc.cdp };
}

interface ChromeTabContext extends ChromeSessionContext {
  tabId: number;
  session: CdpSession;
}

/** Resolve the session and the *attached* tab the operation targets. */
function tabContext(state: ChatState, props: { sessionId?: string; tabId?: string }): ChromeTabContext {
  const ctx = sessionContext(state, props.sessionId);
  const tabId = parseOptionalInt(props.tabId) ?? currentTabId(state);
  if (tabId === undefined) {
    throw new Error(
      'No current tab. Use chrome_list_pages to find a tab id, then chrome_select_page to attach to it (or pass tabId).',
    );
  }
  const session = ctx.cdp.requireSession(ctx.deviceId, tabId);
  return { ...ctx, tabId, session };
}

// ── result envelope helpers ────────────────────────────────

function okResult<T>(
  tool: string,
  props: unknown,
  data: T,
  startTime: number,
  state: ChatState,
  sessionId: string | undefined,
  instructions: string,
): ChromeMacroResult<T> {
  return {
    success: true,
    data,
    tool,
    params: props,
    metadata: {
      executionTime: Date.now() - startTime,
      timestamp: new Date(),
      user: state.user?.id as string,
      ...(sessionId ? { sessionId } : {}),
    },
    instructions,
  };
}

function errorResult(
  tool: string,
  props: unknown,
  err: unknown,
  startTime: number,
  state: ChatState,
  sessionId?: string,
): ChromeMacroResult {
  const message = err instanceof Error ? err.message : String(err);
  return {
    success: false,
    error: message,
    tool,
    params: props,
    metadata: {
      executionTime: Date.now() - startTime,
      timestamp: new Date(),
      user: state.user?.id as string,
      ...(sessionId ? { sessionId } : {}),
    },
    instructions: `## ${tool} failed

${message}

### Recovery Options
- Check the session with \`chrome_session_info\`; start one with \`chrome_open_session\` if needed
- Use \`chrome_list_pages\` to see tabs and \`chrome_select_page\` to attach to one
- If a uid or requestId was not found, read the page again with \`chrome_snapshot\` / \`chrome_list_network_requests\`
- A blocked URL means the bridge URL policy refused it; pick an allowed URL`,
  };
}

// ────────────────────────────────────────────────────────────
// Session / device macros
// ────────────────────────────────────────────────────────────

// ── List devices ───────────────────────────────────────────

export const ChromeListDevices: Macro<ChromeMacroResult, ListDevicesProps> = async (
  props: ListDevicesProps,
  state: ChatState,
): Promise<ChromeMacroResult> => {
  const startTime = Date.now();
  try {
    const svc = getChromeService(state);
    const userId = resolveUserId(state);
    const devices = await svc.listDevices(userId);
    const connected = devices.filter((d) => d.connected).length;

    const list =
      devices.length === 0
        ? 'No Chrome devices are paired for this user. Pair the Reactory Browser Bridge extension first (a pairing code is issued from Reactory and entered in the extension popup).'
        : devices
            .map(
              (d) =>
                `- **${d.label}** — \`${d.deviceId}\` — ${d.connected ? 'connected' : 'offline'}` +
                `${d.browser ? ` — ${d.browser}` : ''}${d.profile ? ` (profile: ${d.profile})` : ''}`,
            )
            .join('\n');

    return okResult(
      'chrome_list_devices',
      props,
      { devices, count: devices.length, connected },
      startTime,
      state,
      undefined,
      `## Chrome Bridge Devices (${devices.length})

${list}

### Next Steps:
- Use \`chrome_open_session\` with a connected \`deviceId\` to start a session
- Only a **connected** device can be leased`,
    );
  } catch (err) {
    return errorResult('chrome_list_devices', props, err, startTime, state);
  }
};

// ── Open session ───────────────────────────────────────────

export const ChromeOpenSession: Macro<ChromeMacroResult, OpenSessionProps> = async (
  props: OpenSessionProps,
  state: ChatState,
): Promise<ChromeMacroResult> => {
  const startTime = Date.now();
  try {
    const svc = getChromeService(state);
    const userId = resolveUserId(state);

    let deviceId = props.deviceId?.trim() || (state.vars?.chromeDeviceId as string | undefined);
    if (!deviceId) {
      const connected = (await svc.listDevices(userId)).filter((d) => d.connected);
      if (connected.length === 1) {
        deviceId = connected[0].deviceId;
      } else if (connected.length === 0) {
        throw new Error(
          'No connected Chrome device. Open Chrome with the Reactory Browser Bridge extension paired for this user, then use chrome_list_devices to see it.',
        );
      } else {
        throw new Error(
          `Multiple Chrome devices are connected (${connected
            .map((d) => `${d.label}=${d.deviceId}`)
            .join(', ')}). Pass deviceId to choose one.`,
        );
      }
    }

    const lease = await svc.openSession({ userId, deviceId, chatSessionId: state.id ?? undefined });

    const vars = ensureVars(state);
    vars.chromeSessionId = lease.sessionId;
    vars.chromeDeviceId = deviceId;
    delete vars.chromeTabId;
    delete vars.chromeCurrentUrl;

    return okResult(
      'chrome_open_session',
      props,
      { sessionId: lease.sessionId, deviceId, createdAt: lease.createdAt },
      startTime,
      state,
      lease.sessionId,
      `## Chrome Session Opened

- **Session ID**: \`${lease.sessionId}\` (stored in \`state.vars.chromeSessionId\`)
- **Device**: \`${deviceId}\`

### Next Steps:
- Use \`chrome_list_pages\` to see open tabs, then \`chrome_select_page\` to attach to one
- Or \`chrome_navigate\` to open a URL (attaches the tab automatically)
- Use \`chrome_snapshot\` to read the page and get element uids
- Use \`chrome_close_session\` when you are done`,
    );
  } catch (err) {
    return errorResult('chrome_open_session', props, err, startTime, state);
  }
};

// ── Close session ──────────────────────────────────────────

export const ChromeCloseSession: Macro<ChromeMacroResult, CloseSessionProps> = async (
  props: CloseSessionProps,
  state: ChatState,
): Promise<ChromeMacroResult> => {
  const startTime = Date.now();
  try {
    const svc = getChromeService(state);
    const userId = resolveUserId(state);
    const sessionId = resolveSessionId(props.sessionId, state);

    const closed = await svc.closeSession(sessionId, userId);

    if (state.vars?.chromeSessionId === sessionId) {
      delete state.vars.chromeSessionId;
      delete state.vars.chromeTabId;
      delete state.vars.chromeCurrentUrl;
    }

    return okResult(
      'chrome_close_session',
      props,
      { sessionId, closed },
      startTime,
      state,
      sessionId,
      closed
        ? `## Chrome Session Closed

Session \`${sessionId}\` is closed: every tab this session attached is detached and the lease is released.

### Next Steps:
- Use \`chrome_open_session\` to start a new session if needed`
        : `## Chrome Session Not Open

Session \`${sessionId}\` was not open (or belongs to another user); no tabs were detached.

### Next Steps:
- Use \`chrome_open_session\` to start a session`,
    );
  } catch (err) {
    return errorResult('chrome_close_session', props, err, startTime, state);
  }
};

// ── List sessions ──────────────────────────────────────────

export const ChromeListSessions: Macro<ChromeMacroResult, ListSessionsProps> = async (
  props: ListSessionsProps,
  state: ChatState,
): Promise<ChromeMacroResult> => {
  const startTime = Date.now();
  try {
    const svc = getChromeService(state);
    const userId = resolveUserId(state);

    const sessions = svc.listSessions(userId).map((lease) => ({
      sessionId: lease.sessionId,
      deviceId: lease.deviceId,
      createdAt: lease.createdAt,
      lastUsedAt: lease.lastUsedAt,
      attachedTabs: svc.cdp.attachedTabIds(lease.deviceId),
    }));

    const lines = sessions.length
      ? sessions
          .map(
            (s) =>
              `- **${s.sessionId}** — device \`${s.deviceId}\` — attached tabs: ${
                s.attachedTabs.length ? s.attachedTabs.join(', ') : 'none'
              }`,
          )
          .join('\n')
      : 'No open Chrome sessions. Use `chrome_open_session` to start one.';

    return okResult(
      'chrome_list_sessions',
      props,
      { sessions, count: sessions.length },
      startTime,
      state,
      (state.vars?.chromeSessionId as string | undefined),
      `## Chrome Sessions (${sessions.length})

${lines}

### Next Steps:
- Use \`chrome_session_info\` for details on one session
- Use \`chrome_close_session\` to release a session`,
    );
  } catch (err) {
    return errorResult('chrome_list_sessions', props, err, startTime, state);
  }
};

// ── Session info ───────────────────────────────────────────

export const ChromeSessionInfo: Macro<ChromeMacroResult, SessionInfoProps> = async (
  props: SessionInfoProps,
  state: ChatState,
): Promise<ChromeMacroResult> => {
  const startTime = Date.now();
  try {
    const ctx = sessionContext(state, props.sessionId);
    const userId = resolveUserId(state);
    const devices = await ctx.svc.listDevices(userId);
    const device = devices.find((d) => d.deviceId === ctx.deviceId);
    const attachedTabs = ctx.cdp.attachedTabIds(ctx.deviceId);
    const tabId = currentTabId(state);

    let page: { url?: string; title?: string } | undefined;
    if (tabId !== undefined) {
      const session = ctx.cdp.getSession(ctx.deviceId, tabId);
      if (session?.isAttached()) {
        page = {};
        try {
          page.url = await session.evaluate<string>('location.href');
          page.title = await session.evaluate<string>('document.title');
        } catch {
          /* the document may be mid-navigation */
        }
      }
    }

    const data = {
      sessionId: ctx.sessionId,
      deviceId: ctx.deviceId,
      userId: ctx.lease.userId,
      createdAt: ctx.lease.createdAt,
      lastUsedAt: ctx.lease.lastUsedAt,
      device: device
        ? {
            label: device.label,
            connected: device.connected,
            browser: device.browser,
            profile: device.profile,
          }
        : undefined,
      attachedTabs,
      currentTabId: tabId,
      page,
    };

    return okResult(
      'chrome_session_info',
      props,
      data,
      startTime,
      state,
      ctx.sessionId,
      `## Chrome Session Info

- **Session**: \`${ctx.sessionId}\`
- **Device**: ${device ? `${device.label} (${device.connected ? 'connected' : 'offline'})` : ctx.deviceId}
- **Attached tabs**: ${attachedTabs.length ? attachedTabs.join(', ') : 'none'}
- **Current tab**: ${tabId ?? 'none'}
${page?.url ? `- **Page**: ${page.title || '(untitled)'} — ${page.url}` : ''}

### Next Steps:
- Use \`chrome_list_pages\` and \`chrome_select_page\` to pick a tab
- Use \`chrome_snapshot\` to read the current page`,
    );
  } catch (err) {
    return errorResult('chrome_session_info', props, err, startTime, state);
  }
};

// ────────────────────────────────────────────────────────────
// Tabs / navigation
// ────────────────────────────────────────────────────────────

// ── List pages ─────────────────────────────────────────────

export const ChromeListPages: Macro<ChromeMacroResult, ListPagesProps> = async (
  props: ListPagesProps,
  state: ChatState,
): Promise<ChromeMacroResult> => {
  const startTime = Date.now();
  try {
    const ctx = sessionContext(state, props.sessionId);
    const tabs = await ctx.svc.listTabs(ctx.deviceId);
    const attached = ctx.cdp.attachedTabIds(ctx.deviceId);
    const current = currentTabId(state);

    const list = tabs.map((t) => ({
      id: t.id,
      title: t.title,
      url: t.url,
      active: t.active,
      status: t.status,
      attached: attached.includes(t.id),
      current: t.id === current,
    }));

    const lines = list.length
      ? list
          .map(
            (t) =>
              `- **${t.id}** ${t.current ? '(current) ' : ''}${t.attached ? '[attached] ' : ''}${t.title || '(untitled)'} — ${t.url || 'about:blank'}`,
          )
          .join('\n')
      : 'No tabs are open.';

    return okResult(
      'chrome_list_pages',
      props,
      { tabs: list, count: list.length },
      startTime,
      state,
      ctx.sessionId,
      `## Chrome Tabs (${list.length})

${lines}

### Next Steps:
- Use \`chrome_select_page\` with a tab id to attach to it and make it the current tab
- Use \`chrome_new_page\` to open a new tab
- \`[attached]\` tabs already have a debugger attached`,
    );
  } catch (err) {
    return errorResult('chrome_list_pages', props, err, startTime, state);
  }
};

// ── New page ───────────────────────────────────────────────

export const ChromeNewPage: Macro<ChromeMacroResult, NewPageProps> = async (
  props: NewPageProps,
  state: ChatState,
): Promise<ChromeMacroResult> => {
  const startTime = Date.now();
  try {
    const ctx = sessionContext(state, props.sessionId);
    const url = props.url?.trim() || 'about:blank';

    const created = await ctx.svc.sendCommand<{ tabId: number }>(ctx.deviceId, 'tabs.create', {
      url,
      active: props.active !== 'false',
    });
    const tabId = created?.tabId;
    if (tabId == null) throw new Error('tabs.create did not return a tabId');

    const session = await ctx.cdp.attach(ctx.deviceId, tabId, { leaseId: ctx.sessionId });
    ensureVars(state).chromeTabId = tabId;

    let loaded = false;
    if (url !== 'about:blank') {
      try {
        await session.waitForLoad(15000);
        loaded = true;
      } catch {
        /* still loading — the caller can wait with chrome_wait_for */
      }
    }

    return okResult(
      'chrome_new_page',
      props,
      { tabId, url, attached: true, loaded },
      startTime,
      state,
      ctx.sessionId,
      `## New Tab Opened

- **Tab ID**: \`${tabId}\` (now the current tab)
- **URL**: ${url}
- **Attached**: yes
- **Loaded**: ${loaded ? 'yes' : 'no (still loading)'}

### Next Steps:
- Use \`chrome_snapshot\` to read the page (gives uids for click/fill)
- Use \`chrome_navigate\` to change the URL
- Use \`chrome_close_page\` to close it`,
    );
  } catch (err) {
    return errorResult('chrome_new_page', props, err, startTime, state);
  }
};

// ── Select page ────────────────────────────────────────────

export const ChromeSelectPage: Macro<ChromeMacroResult, SelectPageProps> = async (
  props: SelectPageProps,
  state: ChatState,
): Promise<ChromeMacroResult> => {
  const startTime = Date.now();
  try {
    const ctx = sessionContext(state, props.sessionId);
    const tabId = parseOptionalInt(props.tabId);
    if (tabId === undefined) throw new Error('tabId is required (see chrome_list_pages).');

    await ctx.cdp.attach(ctx.deviceId, tabId, { leaseId: ctx.sessionId });

    // Best-effort focus — older extension builds do not implement tabs.focus.
    try {
      await ctx.svc.sendCommand(ctx.deviceId, 'tabs.focus', { tabId });
    } catch {
      /* ignore */
    }

    ensureVars(state).chromeTabId = tabId;

    const tabs = await ctx.svc.listTabs(ctx.deviceId);
    const tab = tabs.find((t) => t.id === tabId);

    return okResult(
      'chrome_select_page',
      props,
      { tabId, attached: true, title: tab?.title, url: tab?.url },
      startTime,
      state,
      ctx.sessionId,
      `## Tab Selected

- **Tab ID**: \`${tabId}\` (now the current tab)
- **Title**: ${tab?.title || '(untitled)'}
- **URL**: ${tab?.url || 'about:blank'}

The debugger is attached to this tab — Chrome shows the "is debugging this browser" bar while attached.

### Next Steps:
- Use \`chrome_snapshot\` to read the page and get uids for click/fill
- Use \`chrome_navigate\` to load a URL in this tab`,
    );
  } catch (err) {
    return errorResult('chrome_select_page', props, err, startTime, state);
  }
};

// ── Close page ─────────────────────────────────────────────

export const ChromeClosePage: Macro<ChromeMacroResult, ClosePageProps> = async (
  props: ClosePageProps,
  state: ChatState,
): Promise<ChromeMacroResult> => {
  const startTime = Date.now();
  try {
    const ctx = sessionContext(state, props.sessionId);
    const tabId = parseOptionalInt(props.tabId) ?? currentTabId(state);
    if (tabId === undefined) throw new Error('No current tab and no tabId given. Use chrome_list_pages to find one.');

    try {
      await ctx.cdp.detach(ctx.deviceId, tabId);
    } catch {
      /* not attached — closing the tab is enough */
    }
    await ctx.svc.sendCommand(ctx.deviceId, 'tabs.close', { tabId });

    if (currentTabId(state) === tabId) {
      delete state.vars.chromeTabId;
      delete state.vars.chromeCurrentUrl;
    }

    return okResult(
      'chrome_close_page',
      props,
      { closed: tabId },
      startTime,
      state,
      ctx.sessionId,
      `## Tab Closed

Tab \`${tabId}\` was closed and its debugger detached.

### Next Steps:
- Use \`chrome_list_pages\` to see the remaining tabs
- Use \`chrome_select_page\` to attach to another tab`,
    );
  } catch (err) {
    return errorResult('chrome_close_page', props, err, startTime, state);
  }
};

// ── Navigate ───────────────────────────────────────────────

export const ChromeNavigate: Macro<ChromeMacroResult, NavigateProps> = async (
  props: NavigateProps,
  state: ChatState,
): Promise<ChromeMacroResult> => {
  const startTime = Date.now();
  try {
    const ctx = sessionContext(state, props.sessionId);
    const url = props.url?.trim();
    if (!url) throw new Error('url is required');

    let tabId = parseOptionalInt(props.tabId) ?? currentTabId(state);
    if (tabId === undefined) {
      const tabs = await ctx.svc.listTabs(ctx.deviceId);
      const active = tabs.find((t) => t.active) ?? tabs[0];
      if (!active) throw new Error('No tabs open in this Chrome. Use chrome_new_page to open one.');
      tabId = active.id;
    }

    if (!ctx.cdp.getSession(ctx.deviceId, tabId)?.isAttached()) {
      await ctx.cdp.attach(ctx.deviceId, tabId, { leaseId: ctx.sessionId });
    }
    ensureVars(state).chromeTabId = tabId;

    const result = await ctx.cdp.navigate(ctx.deviceId, tabId, url, {
      timeoutMs: parseOptionalInt(props.timeoutMs),
    });
    ensureVars(state).chromeCurrentUrl = result.url;

    return okResult(
      'chrome_navigate',
      props,
      { tabId, url: result.url, title: result.title },
      startTime,
      state,
      ctx.sessionId,
      `## Navigation Complete

- **Tab ID**: \`${tabId}\`
- **URL**: ${result.url}
- **Title**: ${result.title}

### Next Steps:
- Use \`chrome_snapshot\` to read the page and get uids
- Use \`chrome_wait_for\` if content loads asynchronously
- Use \`chrome_screenshot\` to capture the page`,
    );
  } catch (err) {
    return errorResult('chrome_navigate', props, err, startTime, state);
  }
};

// ── Wait for ───────────────────────────────────────────────

export const ChromeWaitFor: Macro<ChromeMacroResult, WaitForProps> = async (
  props: WaitForProps,
  state: ChatState,
): Promise<ChromeMacroResult> => {
  const startTime = Date.now();
  try {
    const tab = tabContext(state, props);
    const hasCondition = Boolean(
      props.selector || props.text || props.urlContains || props.titleContains || props.expression,
    );
    if (!hasCondition) {
      throw new Error('Provide at least one of selector, text, urlContains, titleContains or expression.');
    }

    const { elapsedMs } = await tab.session.waitFor({
      selector: props.selector,
      text: props.text,
      urlContains: props.urlContains,
      titleContains: props.titleContains,
      expression: props.expression,
      timeoutMs: parseOptionalInt(props.timeoutMs),
    });

    const waitedFor = [
      props.selector ? `selector \`${props.selector}\`` : '',
      props.text ? `text "${props.text}"` : '',
      props.urlContains ? `URL contains "${props.urlContains}"` : '',
      props.titleContains ? `title contains "${props.titleContains}"` : '',
      props.expression ? `expression \`${props.expression}\`` : '',
    ]
      .filter(Boolean)
      .join(', ');

    return okResult(
      'chrome_wait_for',
      props,
      { elapsedMs, waitedFor },
      startTime,
      state,
      tab.sessionId,
      `## Condition Met (${elapsedMs}ms)

Waited for: ${waitedFor}

### Next Steps:
- Use \`chrome_snapshot\` to read the updated page
- Use \`chrome_click\` / \`chrome_fill\` with the new uids`,
    );
  } catch (err) {
    return errorResult('chrome_wait_for', props, err, startTime, state);
  }
};

// ────────────────────────────────────────────────────────────
// Observation
// ────────────────────────────────────────────────────────────

// ── Snapshot ───────────────────────────────────────────────

export const ChromeSnapshot: Macro<ChromeMacroResult, SnapshotProps> = async (
  props: SnapshotProps,
  state: ChatState,
): Promise<ChromeMacroResult> => {
  const startTime = Date.now();
  try {
    const tab = tabContext(state, props);
    const maxNodes = parseIntOr(props.maxNodes, 400);
    const snap = await tab.session.snapshot({ maxNodes });

    return okResult(
      'chrome_snapshot',
      props,
      {
        title: snap.title,
        url: snap.url,
        nodeCount: snap.nodeCount,
        truncated: snap.truncated,
        text: snap.text,
      },
      startTime,
      state,
      tab.sessionId,
      `## Page Snapshot

The page's accessibility tree is in \`data.text\`. Each line is \`[uid] role "name"\` followed by state (level, checked, value, …).

**Use the \`uid\` (e.g. \`e3\`) with \`chrome_click\`, \`chrome_fill\` and \`chrome_hover\`.** Uids stay valid until the next \`chrome_snapshot\` — re-read the page after any DOM change.

- **Title**: ${snap.title || '(untitled)'}
- **URL**: ${snap.url}
- **Nodes**: ${snap.nodeCount}${snap.truncated ? ' (truncated — pass a larger maxNodes)' : ''}`,
    );
  } catch (err) {
    return errorResult('chrome_snapshot', props, err, startTime, state);
  }
};

// ── Screenshot ─────────────────────────────────────────────

export const ChromeScreenshot: Macro<ChromeMacroResult, ScreenshotProps> = async (
  props: ScreenshotProps,
  state: ChatState,
): Promise<ChromeMacroResult> => {
  const startTime = Date.now();
  try {
    const tab = tabContext(state, props);
    const format = (props.format === 'jpeg' ? 'jpeg' : 'png') as 'png' | 'jpeg';
    const quality = parseOptionalInt(props.quality);

    const shot = await tab.session.screenshot({
      format,
      quality,
      fullPage: props.fullPage === 'true',
    });

    const dataRoot = process.env.REACTORY_DATA || process.env.APP_DATA_ROOT || '/tmp';
    // This tool is open to CHROME_USER, so it writes only inside a folder of the
    // caller's own (per client and user), judged on the real path, and writes
    // exactly that path. The caller may name the file; the folder and the
    // extension are not theirs to choose.
    const segment = (value: unknown, fallback: string): string =>
      String(value ?? '').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_') || fallback;
    const user: any = (state as any)?.context?.user ?? state.user;
    const clientKey = segment((state as any)?.context?.partner?.key, '');
    const userId = segment(user?._id ?? user?.id, '');
    if (!clientKey || !userId) throw new Error('A signed-in user in a client is required to save a screenshot.');
    const workspaceDir = path.join(dataRoot, 'profiles', 'reactor', 'chrome', clientKey, userId);
    const requestedName = props.path ? path.basename(String(props.path)).replace(/\.[^.]*$/, '') : '';
    const filename = `${segment(requestedName, `chrome_screenshot_${Date.now()}`)}.${format}`;
    const confined = confineToFolder(path.join(workspaceDir, filename), workspaceDir, 'write a screenshot to');
    if (confined.ok === false) throw new Error(confined.reason);
    const screenshotPath = confined.path;
    fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
    fs.writeFileSync(screenshotPath, Buffer.from(shot.data, 'base64'));

    const sizeKb = Math.max(1, Math.round(shot.bytes / 1024));

    let imageUrl: string | undefined;
    if (screenshotPath.startsWith(dataRoot)) {
      const relativePath = path.relative(dataRoot, screenshotPath);
      imageUrl = safeCDNUrl(relativePath);
    }

    return okResult(
      'chrome_screenshot',
      props,
      { path: screenshotPath, url: imageUrl, sizeKb, format },
      startTime,
      state,
      tab.sessionId,
      `## Screenshot Captured

- **Format**: ${format}
- **Full Page**: ${props.fullPage === 'true'}
- **Size**: ~${sizeKb} KB
- **Saved to**: ${screenshotPath}
${imageUrl ? `- **View Image**: [Open in new tab](${imageUrl})\n\n![Screenshot](${imageUrl})` : ''}

### Next Steps:
- Use \`chrome_snapshot\` for a text view of the same page (cheaper than an image)
- Use \`chrome_click\` / \`chrome_fill\` to interact`,
    );
  } catch (err) {
    return errorResult('chrome_screenshot', props, err, startTime, state);
  }
};

// ── Evaluate ───────────────────────────────────────────────

export const ChromeEvaluate: Macro<ChromeMacroResult, EvaluateProps> = async (
  props: EvaluateProps,
  state: ChatState,
): Promise<ChromeMacroResult> => {
  const startTime = Date.now();
  try {
    const tab = tabContext(state, props);
    if (!props.expression) throw new Error('expression is required');

    const value = await tab.session.evaluate(props.expression);

    return okResult(
      'chrome_evaluate',
      props,
      { value },
      startTime,
      state,
      tab.sessionId,
      `## Evaluation Result

Expression: \`${props.expression}\`

\`\`\`json
${JSON.stringify(value, null, 2)}
\`\`\`

### Next Steps:
- Prefer \`chrome_snapshot\` for reading page structure (it gives uids for interaction)
- Use \`chrome_evaluate\` for computed values, storage and DOM queries by selector`,
    );
  } catch (err) {
    return errorResult('chrome_evaluate', props, err, startTime, state);
  }
};

// ── List console messages ──────────────────────────────────

export const ChromeListConsoleMessages: Macro<ChromeMacroResult, ConsoleListProps> = async (
  props: ConsoleListProps,
  state: ChatState,
): Promise<ChromeMacroResult> => {
  const startTime = Date.now();
  try {
    const tab = tabContext(state, props);
    const all = tab.session.consoleMessagesList();
    const limit = parseIntOr(props.limit, 50);

    const indexed = all.map((m, index) => ({
      index,
      type: m.type,
      text: m.text,
      url: m.url,
      timestamp: new Date(m.timestamp).toISOString(),
    }));
    const filtered = props.type ? indexed.filter((m) => m.type === props.type) : indexed;
    const messages = filtered.slice(-limit);

    const lines = messages.length
      ? messages
          .map((m) => `- [${m.index}] **${m.type}** ${m.text}${m.url ? ` (${m.url})` : ''}`)
          .join('\n')
      : props.type
        ? `No console messages of type "${props.type}".`
        : 'No console messages captured on this tab.';

    return okResult(
      'chrome_list_console_messages',
      props,
      { messages, count: messages.length, total: all.length },
      startTime,
      state,
      tab.sessionId,
      `## Console Messages (${messages.length} of ${all.length})

${lines}

### Next Steps:
- Use \`chrome_get_console_message\` with an index for the full text
- Use \`chrome_list_network_requests\` to see the requests that produced them`,
    );
  } catch (err) {
    return errorResult('chrome_list_console_messages', props, err, startTime, state);
  }
};

// ── Get console message ────────────────────────────────────

export const ChromeGetConsoleMessage: Macro<ChromeMacroResult, ConsoleMessageProps> = async (
  props: ConsoleMessageProps,
  state: ChatState,
): Promise<ChromeMacroResult> => {
  const startTime = Date.now();
  try {
    const tab = tabContext(state, props);
    const index = parseOptionalInt(props.index);
    if (index === undefined) throw new Error('index is required (from chrome_list_console_messages).');

    const all = tab.session.consoleMessagesList();
    const message = all[index];
    if (!message) {
      throw new Error(`No console message at index ${index} (have ${all.length}).`);
    }

    return okResult(
      'chrome_get_console_message',
      props,
      {
        index,
        type: message.type,
        text: message.text,
        url: message.url,
        timestamp: new Date(message.timestamp).toISOString(),
      },
      startTime,
      state,
      tab.sessionId,
      `## Console Message ${index}

- **Type**: ${message.type}
- **Text**: ${message.text || '(empty)'}${message.url ? `\n- **URL**: ${message.url}` : ''}`,
    );
  } catch (err) {
    return errorResult('chrome_get_console_message', props, err, startTime, state);
  }
};

// ── List network requests ──────────────────────────────────

export const ChromeListNetworkRequests: Macro<ChromeMacroResult, NetworkListProps> = async (
  props: NetworkListProps,
  state: ChatState,
): Promise<ChromeMacroResult> => {
  const startTime = Date.now();
  try {
    const tab = tabContext(state, props);
    const all = tab.session.networkRequestsList();
    const limit = parseIntOr(props.limit, 50);

    let requests = all.map((r, index) => ({
      index,
      requestId: r.requestId,
      method: r.method,
      url: r.url,
      resourceType: r.resourceType,
      status: r.status,
      statusText: r.statusText,
      mimeType: r.mimeType,
      errorText: r.errorText,
    }));

    if (props.filter) requests = requests.filter((r) => (r.url || '').includes(props.filter));
    requests = requests.slice(-limit);

    const lines = requests.length
      ? requests
          .map(
            (r) =>
              `- \`${r.requestId}\` **${r.method} ${r.url}** → ${
                r.status !== undefined ? `${r.status} ${r.statusText || ''}`.trim() : r.errorText || '(pending)'
              }`,
          )
          .join('\n')
      : 'No network requests captured on this tab.';

    return okResult(
      'chrome_list_network_requests',
      props,
      { requests, count: requests.length, total: all.length },
      startTime,
      state,
      tab.sessionId,
      `## Network Requests (${requests.length} of ${all.length})

${lines}

### Next Steps:
- Use \`chrome_get_network_request\` with a requestId for the full record`,
    );
  } catch (err) {
    return errorResult('chrome_list_network_requests', props, err, startTime, state);
  }
};

// ── Get network request ────────────────────────────────────

export const ChromeGetNetworkRequest: Macro<ChromeMacroResult, NetworkRequestProps> = async (
  props: NetworkRequestProps,
  state: ChatState,
): Promise<ChromeMacroResult> => {
  const startTime = Date.now();
  try {
    const tab = tabContext(state, props);
    if (!props.requestId) throw new Error('requestId is required (from chrome_list_network_requests).');

    const request = tab.session.networkRequestById(props.requestId);
    if (!request) {
      throw new Error(
        `No network request with requestId "${props.requestId}". Use chrome_list_network_requests to see the captured ids.`,
      );
    }

    return okResult(
      'chrome_get_network_request',
      props,
      {
        requestId: request.requestId,
        url: request.url,
        method: request.method,
        resourceType: request.resourceType,
        status: request.status,
        statusText: request.statusText,
        mimeType: request.mimeType,
        errorText: request.errorText,
        timestamp: new Date(request.timestamp).toISOString(),
      },
      startTime,
      state,
      tab.sessionId,
      `## Network Request \`${request.requestId}\`

- **${request.method}** ${request.url}
- **Status**: ${request.status !== undefined ? `${request.status} ${request.statusText || ''}`.trim() : '(pending)'}
- **Type**: ${request.resourceType || 'n/a'}${request.mimeType ? ` — ${request.mimeType}` : ''}${request.errorText ? `\n- **Failed**: ${request.errorText}` : ''}`,
    );
  } catch (err) {
    return errorResult('chrome_get_network_request', props, err, startTime, state);
  }
};

// ────────────────────────────────────────────────────────────
// Interaction
// ────────────────────────────────────────────────────────────

// ── Click ──────────────────────────────────────────────────

export const ChromeClick: Macro<ChromeMacroResult, ClickProps> = async (
  props: ClickProps,
  state: ChatState,
): Promise<ChromeMacroResult> => {
  const startTime = Date.now();
  try {
    const tab = tabContext(state, props);
    if (!props.uid) throw new Error('uid is required (from chrome_snapshot, e.g. "e3").');

    const pos = await tab.session.click(props.uid, {
      button: (props.button as 'left' | 'right' | 'middle') || 'left',
      clickCount: parseIntOr(props.clickCount, 1),
    });

    return okResult(
      'chrome_click',
      props,
      { uid: props.uid, x: pos.x, y: pos.y },
      startTime,
      state,
      tab.sessionId,
      `## Clicked \`${props.uid}\`

Dispatched a real mouse click at (${Math.round(pos.x)}, ${Math.round(pos.y)}).

### Next Steps:
- Use \`chrome_snapshot\` again to see the new page state (uids from the previous snapshot are stale)
- Use \`chrome_wait_for\` if the click starts asynchronous loading`,
    );
  } catch (err) {
    return errorResult('chrome_click', props, err, startTime, state);
  }
};

// ── Fill ───────────────────────────────────────────────────

export const ChromeFill: Macro<ChromeMacroResult, FillProps> = async (
  props: FillProps,
  state: ChatState,
): Promise<ChromeMacroResult> => {
  const startTime = Date.now();
  try {
    const tab = tabContext(state, props);
    if (!props.uid) throw new Error('uid is required (from chrome_snapshot).');
    if (props.value === undefined || props.value === null) throw new Error('value is required (use "" to clear).');

    const { filled } = await tab.session.fill(props.uid, props.value);

    return okResult(
      'chrome_fill',
      props,
      { uid: props.uid, filled },
      startTime,
      state,
      tab.sessionId,
      filled
        ? `## Filled \`${props.uid}\`

Set the value through the native setter and fired input/change events.

### Next Steps:
- Use \`chrome_snapshot\` to confirm the field's value (it is shown as \`value="…"\`)
- Use \`chrome_click\` on a submit button`
        : `## Could Not Fill \`${props.uid}\`

The element at \`${props.uid}\` does not accept a value (it is not an input, textarea, select or contenteditable).

### Next Steps:
- Use \`chrome_type_text\` after \`chrome_click\` to focus an editable area
- Read the page again with \`chrome_snapshot\` and pick a different uid`,
    );
  } catch (err) {
    return errorResult('chrome_fill', props, err, startTime, state);
  }
};

// ── Type text ──────────────────────────────────────────────

export const ChromeTypeText: Macro<ChromeMacroResult, TypeTextProps> = async (
  props: TypeTextProps,
  state: ChatState,
): Promise<ChromeMacroResult> => {
  const startTime = Date.now();
  try {
    const tab = tabContext(state, props);
    if (props.text === undefined || props.text === null) throw new Error('text is required');

    const { typed } = await tab.session.typeText(props.text);

    return okResult(
      'chrome_type_text',
      props,
      { typed },
      startTime,
      state,
      tab.sessionId,
      `## Typed ${typed} Character(s)

Inserted into the focused element (\`Input.insertText\`).

### Next Steps:
- Use \`chrome_press_key\` (e.g. Enter) to submit
- Use \`chrome_snapshot\` to see the result`,
    );
  } catch (err) {
    return errorResult('chrome_type_text', props, err, startTime, state);
  }
};

// ── Hover ──────────────────────────────────────────────────

export const ChromeHover: Macro<ChromeMacroResult, HoverProps> = async (
  props: HoverProps,
  state: ChatState,
): Promise<ChromeMacroResult> => {
  const startTime = Date.now();
  try {
    const tab = tabContext(state, props);
    if (!props.uid) throw new Error('uid is required (from chrome_snapshot).');

    const pos = await tab.session.hover(props.uid);

    return okResult(
      'chrome_hover',
      props,
      { uid: props.uid, x: pos.x, y: pos.y },
      startTime,
      state,
      tab.sessionId,
      `## Hovered \`${props.uid}\`

Moved the pointer to (${Math.round(pos.x)}, ${Math.round(pos.y)}).

### Next Steps:
- Use \`chrome_snapshot\` to see any menu that appeared`,
    );
  } catch (err) {
    return errorResult('chrome_hover', props, err, startTime, state);
  }
};

// ── Press key ──────────────────────────────────────────────

export const ChromePressKey: Macro<ChromeMacroResult, PressKeyProps> = async (
  props: PressKeyProps,
  state: ChatState,
): Promise<ChromeMacroResult> => {
  const startTime = Date.now();
  try {
    const tab = tabContext(state, props);
    if (!props.key) throw new Error('key is required (e.g. Enter, Tab, Escape, ArrowDown, or a single character).');

    const { key } = await tab.session.pressKey(props.key);

    return okResult(
      'chrome_press_key',
      props,
      { key },
      startTime,
      state,
      tab.sessionId,
      `## Key Pressed: ${key}

Dispatched keyDown + keyUp to the focused element.

### Next Steps:
- Use \`chrome_snapshot\` to see the effect
- Use \`chrome_wait_for\` if the key triggers a navigation or load`,
    );
  } catch (err) {
    return errorResult('chrome_press_key', props, err, startTime, state);
  }
};

// ── Handle dialog ──────────────────────────────────────────

export const ChromeHandleDialog: Macro<ChromeMacroResult, HandleDialogProps> = async (
  props: HandleDialogProps,
  state: ChatState,
): Promise<ChromeMacroResult> => {
  const startTime = Date.now();
  try {
    const tab = tabContext(state, props);
    const accept = props.accept === undefined ? true : props.accept !== 'false';

    await tab.session.handleDialog(accept, props.promptText);

    return okResult(
      'chrome_handle_dialog',
      props,
      { accept, promptText: props.promptText },
      startTime,
      state,
      tab.sessionId,
      `## Dialog ${accept ? 'Accepted' : 'Dismissed'}

### Next Steps:
- Use \`chrome_snapshot\` to see the page after the dialog`,
    );
  } catch (err) {
    return errorResult('chrome_handle_dialog', props, err, startTime, state);
  }
};

// ────────────────────────────────────────────────────────────
// Emulation
// ────────────────────────────────────────────────────────────

// ── Resize ─────────────────────────────────────────────────

export const ChromeResize: Macro<ChromeMacroResult, ResizeProps> = async (
  props: ResizeProps,
  state: ChatState,
): Promise<ChromeMacroResult> => {
  const startTime = Date.now();
  try {
    const tab = tabContext(state, props);
    const width = parseOptionalInt(props.width);
    const height = parseOptionalInt(props.height);
    if (!width || !height || width <= 0 || height <= 0) {
      throw new Error('width and height are required positive integers (e.g. width="1280" height="720").');
    }

    const size = await tab.session.resize(width, height);

    return okResult(
      'chrome_resize',
      props,
      size,
      startTime,
      state,
      tab.sessionId,
      `## Viewport Resized

- **Size**: ${size.width}x${size.height}

### Next Steps:
- Use \`chrome_screenshot\` or \`chrome_snapshot\` to see the layout at the new size`,
    );
  } catch (err) {
    return errorResult('chrome_resize', props, err, startTime, state);
  }
};

// ────────────────────────────────────────────────────────────
// Tool definitions & registry
// ────────────────────────────────────────────────────────────

const COMMON_SESSION_PARAM = {
  sessionId: {
    type: 'string' as const,
    description: 'Chrome session id. Defaults to the active session in state.',
  },
};

const COMMON_TAB_PARAM = {
  tabId: {
    type: 'string' as const,
    description: 'Tab id. Defaults to the current tab in state (set by chrome_select_page / chrome_navigate).',
  },
};

function defineChromeMacro<M extends Macro<ChromeMacroResult, any>>(options: {
  name: string;
  component: M;
  description: string;
  toolDescription: string;
  icon: string;
  safeForAutoExecution: boolean;
  properties: Record<string, unknown>;
  required?: string[];
  tags?: string[];
}): MacroComponentDefinition<M> {
  return {
    nameSpace: 'reactor-macros',
    name: options.name,
    version: '1.0.0',
    component: options.component,
    description: options.description,
    features: [],
    stem: options.name,
    roles: ['DEVELOPER', 'ADMIN', 'CHROME_USER'],
    tags: ['chrome', 'browser', 'bridge', ...(options.tags ?? [])],
    tools: [
      {
        type: 'function',
        safeForAutoExecution: options.safeForAutoExecution,
        function: {
          name: options.name,
          description: options.toolDescription,
          icon: options.icon,
          parameters: {
            type: 'object',
            properties: options.properties,
            ...(options.required && options.required.length ? { required: options.required } : {}),
          },
        },
      },
    ],
  } as MacroComponentDefinition<M>;
}

// ── Session / device registry entries ──────────────────────

export const ChromeListDevicesRegistry = defineChromeMacro({
  name: 'chrome_list_devices',
  component: ChromeListDevices,
  description: 'List Chrome devices paired through the Browser Bridge extension, with their connection state',
  toolDescription:
    'List the Chrome devices this user has paired through the Reactory Browser Bridge extension. Returns each device id, label and whether it is currently connected. Start here: a session needs a connected device.',
  icon: 'devices',
  safeForAutoExecution: true,
  properties: {},
  tags: ['device', 'session', 'list'],
});

export const ChromeOpenSessionRegistry = defineChromeMacro({
  name: 'chrome_open_session',
  component: ChromeOpenSession,
  description: 'Open a Chrome browser bridge session (lease) on a paired device',
  toolDescription:
    'Open a Chrome session (lease) on a paired device. The session id is stored in state and used by all other chrome_* macros. Defaults to the only connected device when deviceId is omitted.',
  icon: 'launch',
  safeForAutoExecution: false,
  properties: {
    deviceId: { type: 'string', description: 'Paired device id from chrome_list_devices. Defaults to the only connected device.' },
  },
  tags: ['session', 'open'],
});

export const ChromeCloseSessionRegistry = defineChromeMacro({
  name: 'chrome_close_session',
  component: ChromeCloseSession,
  description: 'Close a Chrome browser bridge session, detaching every attached tab and releasing the lease',
  toolDescription:
    'Close the Chrome session: detaches every tab this session attached (removes the debugger bar in Chrome) and releases the lease. Uses the active session when sessionId is omitted.',
  icon: 'close',
  safeForAutoExecution: true,
  properties: { ...COMMON_SESSION_PARAM },
  tags: ['session', 'close'],
});

export const ChromeListSessionsRegistry = defineChromeMacro({
  name: 'chrome_list_sessions',
  component: ChromeListSessions,
  description: 'List the open Chrome browser bridge sessions for this user',
  toolDescription: 'List the open Chrome sessions (leases) for the current user, with their attached tabs.',
  icon: 'list',
  safeForAutoExecution: true,
  properties: {},
  tags: ['session', 'list'],
});

export const ChromeSessionInfoRegistry = defineChromeMacro({
  name: 'chrome_session_info',
  component: ChromeSessionInfo,
  description: 'Show details of the active Chrome session: device state, attached tabs and the current page',
  toolDescription:
    'Show the active Chrome session: device label and connection state, attached tab ids, the current tab and (when attached) the current page URL and title.',
  icon: 'info',
  safeForAutoExecution: true,
  properties: { ...COMMON_SESSION_PARAM },
  tags: ['session', 'info'],
});

// ── Tabs / navigation registry entries ─────────────────────

export const ChromeListPagesRegistry = defineChromeMacro({
  name: 'chrome_list_pages',
  component: ChromeListPages,
  description: 'List the tabs open in the Chrome device for this session',
  toolDescription:
    'List open tabs on the leased Chrome device: id, title, url, active, and whether the debugger is attached. Use the id with chrome_select_page.',
  icon: 'tab',
  safeForAutoExecution: true,
  properties: { ...COMMON_SESSION_PARAM },
  tags: ['page', 'tab', 'list'],
});

export const ChromeNewPageRegistry = defineChromeMacro({
  name: 'chrome_new_page',
  component: ChromeNewPage,
  description: 'Open a new tab in Chrome, attach the debugger and make it the current tab',
  toolDescription:
    'Open a new tab (optionally at a URL), attach the debugger to it and make it the current tab. Returns the tab id.',
  icon: 'add',
  safeForAutoExecution: false,
  properties: {
    url: { type: 'string', description: 'URL to open. Defaults to about:blank.' },
    active: { type: 'string', description: 'Open in the foreground: "true" (default) or "false".' },
    ...COMMON_SESSION_PARAM,
  },
  tags: ['page', 'tab', 'create'],
});

export const ChromeSelectPageRegistry = defineChromeMacro({
  name: 'chrome_select_page',
  component: ChromeSelectPage,
  description: 'Attach the debugger to a Chrome tab and make it the current tab',
  toolDescription:
    'Select a tab by id, attach the debugger to it and make it the current tab. Required before chrome_snapshot / chrome_click / chrome_fill on an existing tab (chrome_navigate attaches automatically).',
  icon: 'select_window',
  safeForAutoExecution: false,
  properties: {
    tabId: { type: 'string', description: 'Tab id from chrome_list_pages.' },
    ...COMMON_SESSION_PARAM,
  },
  required: ['tabId'],
  tags: ['page', 'tab', 'select'],
});

export const ChromeClosePageRegistry = defineChromeMacro({
  name: 'chrome_close_page',
  component: ChromeClosePage,
  description: 'Close a Chrome tab and detach its debugger',
  toolDescription: 'Close a tab (current tab when tabId omitted) and detach its debugger.',
  icon: 'tab_unselected',
  safeForAutoExecution: false,
  properties: {
    tabId: { type: 'string', description: 'Tab id to close. Defaults to the current tab.' },
    ...COMMON_SESSION_PARAM,
  },
  tags: ['page', 'tab', 'close'],
});

export const ChromeNavigateRegistry = defineChromeMacro({
  name: 'chrome_navigate',
  component: ChromeNavigate,
  description: 'Navigate a Chrome tab to a URL (enforces the URL policy) and wait for it to load',
  toolDescription:
    'Navigate the current tab (or tabId) to a URL. Attaches the debugger if the tab is not attached, waits for the document to load, and checks the URL against the bridge policy before navigating.',
  icon: 'navigation',
  safeForAutoExecution: false,
  properties: {
    url: { type: 'string', description: 'URL to navigate to.' },
    tabId: { type: 'string', description: 'Tab id to navigate. Defaults to the current tab.' },
    timeoutMs: { type: 'string', description: 'Load timeout in ms (default 15000).' },
    ...COMMON_SESSION_PARAM,
  },
  required: ['url'],
  tags: ['navigate', 'page'],
});

export const ChromeWaitForRegistry = defineChromeMacro({
  name: 'chrome_wait_for',
  component: ChromeWaitFor,
  description: 'Wait until a selector, text, URL, title or expression condition is true on the page',
  toolDescription:
    'Wait until a condition on the page is true: a CSS selector exists, text is present, the URL/title contains a substring, or an expression is truthy. Provide at least one condition.',
  icon: 'hourglass_empty',
  safeForAutoExecution: true,
  properties: {
    selector: { type: 'string', description: 'CSS selector that must exist.' },
    text: { type: 'string', description: 'Substring that must appear in the page text.' },
    urlContains: { type: 'string', description: 'Substring the URL must contain.' },
    titleContains: { type: 'string', description: 'Substring the title must contain.' },
    expression: { type: 'string', description: 'JavaScript expression that must be truthy.' },
    timeoutMs: { type: 'string', description: 'Timeout in ms (default 15000).' },
    ...COMMON_TAB_PARAM,
    ...COMMON_SESSION_PARAM,
  },
  tags: ['wait', 'page'],
});

// ── Observation registry entries ───────────────────────────

export const ChromeSnapshotRegistry = defineChromeMacro({
  name: 'chrome_snapshot',
  component: ChromeSnapshot,
  description: 'Read the page accessibility tree as text with element uids for clicking and filling',
  toolDescription:
    'Read the page: returns a compact accessibility tree where each line is [uid] role "name". Use the uid with chrome_click, chrome_fill or chrome_hover. Uids are refreshed by each snapshot. This is the primary way to read a page.',
  icon: 'account_tree',
  safeForAutoExecution: true,
  properties: {
    maxNodes: { type: 'string', description: 'Maximum nodes to include (default 400).' },
    ...COMMON_TAB_PARAM,
    ...COMMON_SESSION_PARAM,
  },
  tags: ['snapshot', 'observe', 'accessibility'],
});

export const ChromeScreenshotRegistry = defineChromeMacro({
  name: 'chrome_screenshot',
  component: ChromeScreenshot,
  description: 'Capture a screenshot of the current Chrome tab and save it to the workspace',
  toolDescription:
    'Capture a screenshot of the current tab (or tabId) as PNG or JPEG, save it in your own screenshot folder and return its path and URL.',
  icon: 'photo_camera',
  safeForAutoExecution: true,
  properties: {
    format: { type: 'string', description: 'Image format: png (default) or jpeg.', enum: ['png', 'jpeg'] },
    quality: { type: 'string', description: 'JPEG quality 0-100 (jpeg only).' },
    fullPage: { type: 'string', description: 'Capture the full scrollable page: "true" or "false" (default "false").' },
    path: { type: 'string', description: 'File name for the screenshot. It is saved in your own screenshot folder, with the extension of the format.' },
    ...COMMON_TAB_PARAM,
    ...COMMON_SESSION_PARAM,
  },
  tags: ['screenshot', 'observe'],
});

export const ChromeEvaluateRegistry = defineChromeMacro({
  name: 'chrome_evaluate',
  component: ChromeEvaluate,
  description: 'Evaluate a JavaScript expression in the page context and return its value',
  toolDescription:
    'Evaluate a JavaScript expression in the page and return its value. Prefer chrome_snapshot for reading page structure; use this for computed values, storage or selector queries.',
  icon: 'code',
  safeForAutoExecution: false,
  properties: {
    expression: { type: 'string', description: 'JavaScript expression to evaluate in the page context.' },
    ...COMMON_TAB_PARAM,
    ...COMMON_SESSION_PARAM,
  },
  required: ['expression'],
  tags: ['evaluate', 'javascript'],
});

export const ChromeListConsoleMessagesRegistry = defineChromeMacro({
  name: 'chrome_list_console_messages',
  component: ChromeListConsoleMessages,
  description: 'List console messages and exceptions captured on the tab',
  toolDescription:
    'List console messages captured on the tab since it was attached (console.* calls, exceptions, browser log entries). Filter by type or limit the number returned.',
  icon: 'terminal',
  safeForAutoExecution: true,
  properties: {
    type: { type: 'string', description: 'Only messages of this type: log, warning, error, info, exception, …' },
    limit: { type: 'string', description: 'Maximum messages to return (default 50).' },
    ...COMMON_TAB_PARAM,
    ...COMMON_SESSION_PARAM,
  },
  tags: ['console', 'observe', 'debug'],
});

export const ChromeGetConsoleMessageRegistry = defineChromeMacro({
  name: 'chrome_get_console_message',
  component: ChromeGetConsoleMessage,
  description: 'Get one console message captured on the tab by index',
  toolDescription: 'Return the full console message at an index from chrome_list_console_messages.',
  icon: 'notes',
  safeForAutoExecution: true,
  properties: {
    index: { type: 'string', description: 'Index from chrome_list_console_messages.' },
    ...COMMON_TAB_PARAM,
    ...COMMON_SESSION_PARAM,
  },
  required: ['index'],
  tags: ['console', 'observe', 'debug'],
});

export const ChromeListNetworkRequestsRegistry = defineChromeMacro({
  name: 'chrome_list_network_requests',
  component: ChromeListNetworkRequests,
  description: 'List the network requests captured on the tab',
  toolDescription:
    'List network requests captured on the tab since it was attached: requestId, method, url, status, type, and failure text. Filter by URL substring or limit the result.',
  icon: 'swap_horiz',
  safeForAutoExecution: true,
  properties: {
    filter: { type: 'string', description: 'Only requests whose URL contains this substring.' },
    limit: { type: 'string', description: 'Maximum requests to return (default 50).' },
    ...COMMON_TAB_PARAM,
    ...COMMON_SESSION_PARAM,
  },
  tags: ['network', 'observe', 'debug'],
});

export const ChromeGetNetworkRequestRegistry = defineChromeMacro({
  name: 'chrome_get_network_request',
  component: ChromeGetNetworkRequest,
  description: 'Get one captured network request by requestId',
  toolDescription: 'Return the network request record for a requestId from chrome_list_network_requests.',
  icon: 'receipt_long',
  safeForAutoExecution: true,
  properties: {
    requestId: { type: 'string', description: 'requestId from chrome_list_network_requests.' },
    ...COMMON_TAB_PARAM,
    ...COMMON_SESSION_PARAM,
  },
  required: ['requestId'],
  tags: ['network', 'observe', 'debug'],
});

// ── Interaction registry entries ───────────────────────────

export const ChromeClickRegistry = defineChromeMacro({
  name: 'chrome_click',
  component: ChromeClick,
  description: 'Click an element in Chrome by its snapshot uid (real mouse event)',
  toolDescription:
    'Click the element identified by a uid from chrome_snapshot (a real mouse press/release at the element centre). Re-run chrome_snapshot afterwards because uids change with the DOM.',
  icon: 'ads_click',
  safeForAutoExecution: false,
  properties: {
    uid: { type: 'string', description: 'Element uid from chrome_snapshot, e.g. "e3".' },
    button: { type: 'string', description: 'Mouse button: left (default), right or middle.' },
    clickCount: { type: 'string', description: 'Number of clicks (default 1).' },
    ...COMMON_TAB_PARAM,
    ...COMMON_SESSION_PARAM,
  },
  required: ['uid'],
  tags: ['interact', 'click'],
});

export const ChromeFillRegistry = defineChromeMacro({
  name: 'chrome_fill',
  component: ChromeFill,
  description: 'Set the value of an input, textarea, select or contenteditable identified by a snapshot uid',
  toolDescription:
    'Set the value of an input/textarea/select/contenteditable identified by its snapshot uid. Uses the native value setter and fires input/change so frameworks (React) see it.',
  icon: 'edit',
  safeForAutoExecution: false,
  properties: {
    uid: { type: 'string', description: 'Element uid from chrome_snapshot.' },
    value: { type: 'string', description: 'Value to set ("" clears the field).' },
    ...COMMON_TAB_PARAM,
    ...COMMON_SESSION_PARAM,
  },
  required: ['uid', 'value'],
  tags: ['interact', 'fill', 'input'],
});

export const ChromeTypeTextRegistry = defineChromeMacro({
  name: 'chrome_type_text',
  component: ChromeTypeText,
  description: 'Insert text into the currently focused element in Chrome',
  toolDescription:
    'Insert text into whatever element currently has focus (Input.insertText). Use after chrome_click to focus an editable area.',
  icon: 'keyboard',
  safeForAutoExecution: false,
  properties: {
    text: { type: 'string', description: 'Text to insert.' },
    ...COMMON_TAB_PARAM,
    ...COMMON_SESSION_PARAM,
  },
  required: ['text'],
  tags: ['interact', 'type'],
});

export const ChromeHoverRegistry = defineChromeMacro({
  name: 'chrome_hover',
  component: ChromeHover,
  description: 'Move the mouse over an element in Chrome by its snapshot uid',
  toolDescription: 'Move the mouse pointer over the element identified by a snapshot uid.',
  icon: 'mouse',
  safeForAutoExecution: false,
  properties: {
    uid: { type: 'string', description: 'Element uid from chrome_snapshot.' },
    ...COMMON_TAB_PARAM,
    ...COMMON_SESSION_PARAM,
  },
  required: ['uid'],
  tags: ['interact', 'hover'],
});

export const ChromePressKeyRegistry = defineChromeMacro({
  name: 'chrome_press_key',
  component: ChromePressKey,
  description: 'Press a key (Enter, Tab, Escape, arrows, …) in Chrome',
  toolDescription:
    'Press a key on the focused element: Enter, Tab, Escape, Backspace, Delete, ArrowUp/Down/Left/Right, Home, End, PageUp, PageDown, Space, or a single character.',
  icon: 'keyboard_alt',
  safeForAutoExecution: false,
  properties: {
    key: { type: 'string', description: 'Key name (Enter, Tab, Escape, ArrowDown, …) or a single character.' },
    ...COMMON_TAB_PARAM,
    ...COMMON_SESSION_PARAM,
  },
  required: ['key'],
  tags: ['interact', 'key'],
});

export const ChromeHandleDialogRegistry = defineChromeMacro({
  name: 'chrome_handle_dialog',
  component: ChromeHandleDialog,
  description: 'Accept or dismiss a JavaScript dialog (alert, confirm, prompt) in Chrome',
  toolDescription:
    'Accept or dismiss the page\'s open JavaScript dialog (alert / confirm / prompt / beforeunload). Pass promptText for a prompt dialog.',
  icon: 'check_circle',
  safeForAutoExecution: false,
  properties: {
    accept: { type: 'string', description: 'Accept the dialog: "true" (default) or "false" to dismiss.' },
    promptText: { type: 'string', description: 'Text to enter for a prompt() dialog.' },
    ...COMMON_TAB_PARAM,
    ...COMMON_SESSION_PARAM,
  },
  tags: ['interact', 'dialog'],
});

export const ChromeResizeRegistry = defineChromeMacro({
  name: 'chrome_resize',
  component: ChromeResize,
  description: 'Resize the emulated viewport of the current Chrome tab',
  toolDescription:
    'Resize the emulated viewport for the current tab (Emulation.setDeviceMetricsOverride) — use to check responsive layouts.',
  icon: 'aspect_ratio',
  safeForAutoExecution: true,
  properties: {
    width: { type: 'string', description: 'Viewport width in CSS pixels.' },
    height: { type: 'string', description: 'Viewport height in CSS pixels.' },
    ...COMMON_TAB_PARAM,
    ...COMMON_SESSION_PARAM,
  },
  required: ['width', 'height'],
  tags: ['emulate', 'viewport', 'resize'],
});

/**
 * All Chrome Browser Bridge macro registry entries exported as an array.
 */
export const ChromeMacros: MacroComponentDefinition<unknown>[] = [
  ChromeListDevicesRegistry,
  ChromeOpenSessionRegistry,
  ChromeCloseSessionRegistry,
  ChromeListSessionsRegistry,
  ChromeSessionInfoRegistry,
  ChromeListPagesRegistry,
  ChromeNewPageRegistry,
  ChromeSelectPageRegistry,
  ChromeClosePageRegistry,
  ChromeNavigateRegistry,
  ChromeWaitForRegistry,
  ChromeSnapshotRegistry,
  ChromeScreenshotRegistry,
  ChromeEvaluateRegistry,
  ChromeListConsoleMessagesRegistry,
  ChromeGetConsoleMessageRegistry,
  ChromeListNetworkRequestsRegistry,
  ChromeGetNetworkRequestRegistry,
  ChromeClickRegistry,
  ChromeFillRegistry,
  ChromeTypeTextRegistry,
  ChromeHoverRegistry,
  ChromePressKeyRegistry,
  ChromeHandleDialogRegistry,
  ChromeResizeRegistry,
];
