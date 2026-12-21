/**
 * Macro prop/result types for the Chrome Browser Bridge macro set (`chrome_*`).
 *
 * The agent drives a Chrome that the user has paired through the browser
 * bridge extension. Unlike Playwright (a server-spawned headless browser),
 * every call here is a lease + a tab the extension has attached a debugger to.
 *
 * All prop interfaces use string-serialisable types because tool parameters
 * from the model arrive as strings.
 */

// ── Shared result shape ────────────────────────────────────

export interface ChromeMacroResult<T = unknown> {
  success: boolean;
  error?: string;
  data?: T;
  tool: string;
  params: unknown;
  metadata?: {
    executionTime: number;
    timestamp: Date;
    user?: string;
    sessionId?: string;
  };
  instructions?: string;
}

// ── Session / device ───────────────────────────────────────

export interface ListDevicesProps {
  // no parameters
}

export interface OpenSessionProps {
  /** Paired device to lease. Defaults to the only connected device. */
  deviceId?: string;
}

export interface CloseSessionProps {
  /** Session to close (defaults to state.vars.chromeSessionId) */
  sessionId?: string;
}

export interface ListSessionsProps {
  // no parameters
}

export interface SessionInfoProps {
  sessionId?: string;
}

// ── Tabs / navigation ──────────────────────────────────────

export interface ListPagesProps {
  sessionId?: string;
}

export interface NewPageProps {
  /** URL to open in the new tab. Defaults to about:blank. */
  url?: string;
  /** Open in the background: "false" keeps the current tab focused. */
  active?: string;
  sessionId?: string;
}

export interface SelectPageProps {
  /** Tab id from chrome_list_pages */
  tabId: string;
  sessionId?: string;
}

export interface ClosePageProps {
  /** Tab id to close. Defaults to the current tab. */
  tabId?: string;
  sessionId?: string;
}

export interface NavigateProps {
  url: string;
  /** Tab to navigate. Defaults to the current tab (or the active tab). */
  tabId?: string;
  timeoutMs?: string;
  sessionId?: string;
}

export interface WaitForProps {
  selector?: string;
  text?: string;
  urlContains?: string;
  titleContains?: string;
  expression?: string;
  timeoutMs?: string;
  tabId?: string;
  sessionId?: string;
}

// ── Observation ────────────────────────────────────────────

export interface SnapshotProps {
  /** Maximum nodes to include (default 400). */
  maxNodes?: string;
  tabId?: string;
  sessionId?: string;
}

export interface ScreenshotProps {
  /** Image format: png (default) or jpeg */
  format?: string;
  /** JPEG quality 0-100 (only for jpeg) */
  quality?: string;
  /** Capture the full scrollable page: "true" or "false" */
  fullPage?: string;
  /** Where to save the file. Defaults to the persona workspace. */
  path?: string;
  tabId?: string;
  sessionId?: string;
}

export interface EvaluateProps {
  /** JavaScript expression to evaluate in the page */
  expression: string;
  tabId?: string;
  sessionId?: string;
}

export interface ConsoleListProps {
  /** Only messages of this type (log, warning, error, info, exception, …) */
  type?: string;
  /** Maximum messages to return (default 50, newest last) */
  limit?: string;
  tabId?: string;
  sessionId?: string;
}

export interface ConsoleMessageProps {
  /** Index from chrome_list_console_messages */
  index: string;
  tabId?: string;
  sessionId?: string;
}

export interface NetworkListProps {
  /** Only requests whose URL contains this substring */
  filter?: string;
  /** Maximum requests to return (default 50) */
  limit?: string;
  tabId?: string;
  sessionId?: string;
}

export interface NetworkRequestProps {
  /** requestId from chrome_list_network_requests */
  requestId: string;
  tabId?: string;
  sessionId?: string;
}

// ── Interaction ────────────────────────────────────────────

export interface ClickProps {
  /** Element uid from chrome_snapshot */
  uid: string;
  /** Mouse button: left (default), right, middle */
  button?: string;
  clickCount?: string;
  tabId?: string;
  sessionId?: string;
}

export interface FillProps {
  /** Element uid from chrome_snapshot */
  uid: string;
  /** Value to set */
  value: string;
  tabId?: string;
  sessionId?: string;
}

export interface TypeTextProps {
  text: string;
  tabId?: string;
  sessionId?: string;
}

export interface HoverProps {
  uid: string;
  tabId?: string;
  sessionId?: string;
}

export interface PressKeyProps {
  /** Named key (Enter, Tab, Escape, ArrowDown, …) or a single character */
  key: string;
  tabId?: string;
  sessionId?: string;
}

export interface HandleDialogProps {
  /** Accept the dialog: "true" (default) or "false" to dismiss */
  accept?: string;
  /** Text for a prompt() dialog */
  promptText?: string;
  tabId?: string;
  sessionId?: string;
}

// ── Emulation ──────────────────────────────────────────────

export interface ResizeProps {
  width: string;
  height: string;
  tabId?: string;
  sessionId?: string;
}
