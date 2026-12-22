/**
 * MCP client for the mobile workflow steps.
 *
 * The mobile capability is provided by the `mobile-next/mobile-mcp` MCP server
 * (Android emulators, iOS simulators, real devices). A workflow step has no
 * chat session and no `ChatState`, so it cannot use the `mcp` chat macro's
 * per-session connection list. This module resolves the server from the same
 * MCP catalog the chat macro reads (`~/.reactor/mcp.json` + the operator
 * `available.yaml`), connects to it on first use and keeps the connection for
 * the life of the process — a workflow's steps reuse one MCP server process
 * instead of spawning `npx @mobilenext/mobile-mcp` per step.
 *
 * The server id defaults to `mobile` (the catalog entry the setup uses) and can
 * be overridden per step with `config.serverId`.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { findCatalogEntry } from '../../../ai/macro/mcp/catalog';
import { isLocalMode } from '../../../ai/macro/mcp/runtime-mode';

/** Catalog id of the mobile-mcp server (see ~/.reactor/mcp.json). */
export const MOBILE_MCP_SERVER_ID = 'mobile';

/**
 * Per-call timeout. The MCP SDK default is 60s, which a first simulator call can
 * exceed: mobile-mcp auto-installs its on-device agent (~30s) and then answers.
 */
export const DEFAULT_MOBILE_TOOL_TIMEOUT_MS = 120_000;

export interface MobileMcpImage {
  mimeType: string;
  /** base64 (no data: prefix) */
  data: string;
}

export interface MobileMcpToolResult {
  /** The MCP tool reported an error (result.isError). */
  isError: boolean;
  /** Concatenated text content blocks. */
  text: string;
  /** The text parsed as JSON, when the text is a JSON object/array. */
  json?: unknown;
  images: MobileMcpImage[];
  /** The raw content blocks, for callers that need something unusual. */
  content: unknown[];
}

export interface CallMobileToolOptions {
  serverId?: string;
  timeoutMs?: number;
}

const connections = new Map<string, Promise<Client>>();

const stdioAllowed = (): boolean => isLocalMode() || process.env.REACTORY_MCP_STDIO_ENABLED === 'true';

async function connect(serverId: string): Promise<Client> {
  const entry = findCatalogEntry(serverId);
  if (!entry) {
    throw new Error(
      `No MCP service "${serverId}" in the MCP catalog. Add it to ~/.reactor/mcp.json ` +
        `(mcpServers) or the operator catalog (profiles/reactor/mcp/available.yaml).`
    );
  }

  const client = new Client({ name: 'reactor-workflow-mobile', version: '1.0.0' });

  if (entry.transport === 'stdio') {
    if (!stdioAllowed()) {
      throw new Error(
        `MCP service "${serverId}" uses the stdio transport, which is disabled in this runtime. ` +
          `It is enabled in local mode (IS_DESKTOP_INSTALL=true); on a server deployment set REACTORY_MCP_STDIO_ENABLED=true.`
      );
    }
    if (!entry.command) {
      throw new Error(`MCP service "${serverId}" is missing its "command" (required for stdio).`);
    }
    await client.connect(
      new StdioClientTransport({
        command: entry.command,
        args: entry.args ?? [],
        env: entry.env,
        cwd: entry.cwd,
      })
    );
    return client;
  }

  if (entry.transport === 'http') {
    if (!entry.url) {
      throw new Error(`MCP service "${serverId}" is missing its "url" (required for http).`);
    }
    const headers: Record<string, string> = { ...(entry.headers ?? {}) };
    await client.connect(
      new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers } })
    );
    return client;
  }

  throw new Error(`MCP service "${serverId}" declares unsupported transport "${entry.transport}".`);
}

/**
 * The process-wide MCP client for a server id, connected on first call.
 *
 * A rejected connect is removed from the cache so a later call retries.
 */
export async function getMobileMcpClient(serverId: string = MOBILE_MCP_SERVER_ID): Promise<Client> {
  const existing = connections.get(serverId);
  if (existing) {
    try {
      return await existing;
    } catch (err) {
      connections.delete(serverId);
      throw err;
    }
  }

  const pending = connect(serverId);
  connections.set(serverId, pending);
  try {
    return await pending;
  } catch (err) {
    connections.delete(serverId);
    throw err;
  }
}

/**
 * Normalise an MCP `callTool` result into text + parsed JSON + images.
 *
 * mobile-mcp returns its payloads as a text block containing JSON
 * (`mobile_list_available_devices`) or JSONL (`mobile_get_device_logs`), text
 * (`mobile_press_button`) or text + image (`mobile_take_screenshot`).
 */
export function normaliseMobileToolResult(raw: any): MobileMcpToolResult {
  const content: unknown[] = Array.isArray(raw?.content) ? raw.content : [];
  const texts: string[] = [];
  const images: MobileMcpImage[] = [];

  for (const item of content as any[]) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'text' && typeof item.text === 'string') {
      texts.push(item.text);
    } else if (item.type === 'image' && typeof item.data === 'string') {
      images.push({ mimeType: item.mimeType || 'image/jpeg', data: item.data });
    }
  }

  const text = texts.join('\n');
  let json: unknown;
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      json = JSON.parse(trimmed);
    } catch {
      json = undefined;
    }
  }

  return { isError: raw?.isError === true, text, json, images, content };
}

/**
 * Call one mobile-mcp tool. Errors from the MCP transport (timeout, the child
 * process died) drop the cached connection so the next call reconnects.
 */
export async function callMobileMcpTool(
  tool: string,
  args: Record<string, unknown> = {},
  options: CallMobileToolOptions = {}
): Promise<MobileMcpToolResult> {
  const serverId = options.serverId || MOBILE_MCP_SERVER_ID;
  const client = await getMobileMcpClient(serverId);

  try {
    const raw: any = await client.callTool(
      { name: tool, arguments: args },
      undefined,
      { timeout: options.timeoutMs ?? DEFAULT_MOBILE_TOOL_TIMEOUT_MS }
    );
    return normaliseMobileToolResult(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    connections.delete(serverId);
    try {
      await client.close();
    } catch {
      /* noop */
    }
    throw new Error(`MCP tool "${tool}" failed: ${message}`);
  }
}

/** Close every cached connection (tests / shutdown). */
export async function resetMobileMcpClients(): Promise<void> {
  const pending = Array.from(connections.values());
  connections.clear();
  await Promise.all(
    pending.map(async (p) => {
      try {
        const client = await p;
        await client.close();
      } catch {
        /* noop */
      }
    })
  );
}
