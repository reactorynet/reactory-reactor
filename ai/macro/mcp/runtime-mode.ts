/**
 * Runtime-mode detection for MCP flows.
 *
 * "Local mode" means Reactory is running on the user's own machine (the wrapped
 * electron desktop shell or an explicit local install). In that mode an OAuth
 * redirect to `localhost` works and the system browser can be opened, so the
 * consent flow can be near-seamless. In server mode consent must happen
 * out-of-band (the macro surfaces an authorization URL).
 *
 * The canonical signal (`IS_DESKTOP_INSTALL`, with `IS_LOCAL_MODE` as an alias,
 * and the electron runtime) now lives in `ai/tool-environment.ts` together with
 * the tool execution-environment enum. It is re-exported here so the MCP module
 * and every existing importer keep working unchanged.
 */
export { isLocalMode } from '../../tool-environment';
