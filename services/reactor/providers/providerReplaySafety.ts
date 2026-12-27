/** A logical provider operation may include tool effects and transcript writes,
 * not just an HTTP request. Its replay fence must survive adapter error wrapping. */
export interface ProviderReplayState {
  responseStarted: boolean;
  onResponseStarted?: () => void;
}

export function markProviderResponseStarted(state?: ProviderReplayState): void {
  if (!state || state.responseStarted) return;
  state.responseStarted = true;
  state.onResponseStarted?.();
}

/** Follow causes as well: wrappers must not turn an unsafe operation into a
 * retryable transport error. Cycle detection also handles malformed SDK errors. */
export function isProviderReplayUnsafe(error: any): boolean {
  const seen = new Set<any>();
  let current = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    if (current.replayUnsafe === true) return true;
    current = current.cause;
  }
  return false;
}
