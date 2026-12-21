import { MCPClient } from "../../openai/types/chat";

/**
 * Process-level registry of *connected* MCP clients.
 *
 * `ChatState` is rebuilt from the conversation document on every macro call, so
 * a client stored on `state.mcpClients` only lives for that one call. The
 * `connect` command therefore returned "connected" (and the transport was
 * alive), but the next `call-tool` rehydrated a fresh, unconnected transport
 * and failed with "Not connected" — every `connect` leaked a child process.
 *
 * Keep the connected client here, keyed by the session folder and the
 * connection id (a uuid per session), and let `loadClientsFromSession` reuse
 * it. On a process restart the registry is empty, so the persisted `active`
 * status is reset to `inactive` exactly as before and the agent reconnects.
 */
const liveClients = new Map<string, MCPClient>();

const keyOf = (sessionFolder: string | undefined, connectionId: string): string | null =>
  sessionFolder && connectionId ? `${sessionFolder}::${connectionId}` : null;

/** Remember the client this process has connected, so later calls can reuse it. */
export const rememberLiveClient = (sessionFolder: string | undefined, client: MCPClient): void => {
  const key = keyOf(sessionFolder, client.id);
  if (key) liveClients.set(key, client);
};

/** The connected client for this session + connection, if it is still held. */
export const recallLiveClient = (
  sessionFolder: string | undefined,
  connectionId: string,
): MCPClient | undefined => {
  const key = keyOf(sessionFolder, connectionId);
  return key ? liveClients.get(key) : undefined;
};

/** Drop the entry (after a disconnect, or a logout that invalidates the session). */
export const forgetLiveClient = (sessionFolder: string | undefined, connectionId: string): void => {
  const key = keyOf(sessionFolder, connectionId);
  if (key) liveClients.delete(key);
};

/** Tests only — the registry is process-level and outlives a single case. */
export const clearLiveClients = (): void => {
  liveClients.clear();
};
