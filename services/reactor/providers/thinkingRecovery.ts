/**
 * Claude's thinking blocks are bound to the conversation that produced them: the system prompt,
 * the tools and every message before the block. A replayed block is refused once any of that has
 * changed ("The block is bound to a different conversation"), or when it cannot be read at all.
 */
const BINDING_MESSAGE =
  /`?(signature|data)`? in `?(redacted_)?thinking`? block|bound to a different conversation/i;

export function isThinkingBindingMessage(message: unknown): boolean {
  return BINDING_MESSAGE.test(`${message ?? ''}`);
}

/**
 * Removes thinking blocks in place, from the assistant turns before the latest user turn
 * ("earlier") or from every turn ("all"). The latest user turn is the last user message with
 * something other than tool results: the turns after it are the current tool round. Removing a
 * leading run of blocks keeps the rest valid. True when it removed a block.
 */
export function removeThinkingInPlace(
  messages: Array<{ role?: string; content?: any }>,
  scope: 'earlier' | 'all',
  is: { thinking: (block: any) => boolean; toolResult: (block: any) => boolean },
): boolean {
  const blocksOf = (content: any): any[] => (Array.isArray(content) ? content : content ? [content] : []);
  let end = messages.length;
  if (scope === 'earlier') {
    end = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user' && blocksOf(messages[i].content).some((block) => !is.toolResult(block))) {
        end = i;
        break;
      }
    }
  }
  let removed = false;
  for (let i = 0; i < end; i++) {
    const message = messages[i];
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    const content = message.content.filter((block: any) => !is.thinking(block));
    if (content.length !== message.content.length) {
      messages[i] = { ...message, content };
      removed = true;
    }
  }
  return removed;
}

export interface ThinkingRecoveryAdapter {
  isBindingError: (error: any) => boolean;
  isThinking: (block: any) => boolean;
  isToolResult: (block: any) => boolean;
  /** Called before each retry, with what is being left out. */
  onRetry: (omitted: string, error: any) => void;
}

/**
 * Sends a request built from `messages`, recovering from a refused thinking block.
 *
 * The prefix changes when an earlier turn is edited, a compaction runs or a release changes the
 * persona prompt. The refusal comes before any output, so this retries without the earlier
 * turns' thinking, and then without any. The removal is made in `messages` itself, so later
 * rounds of a tool loop send what was accepted.
 */
export async function sendWithThinkingRecovery<T>(
  messages: Array<{ role?: string; content?: any }>,
  send: () => Promise<T>,
  adapter: ThinkingRecoveryAdapter,
): Promise<T> {
  try {
    return await send();
  } catch (error) {
    if (!adapter.isBindingError(error)) throw error;
    let refused: any = error;
    for (const scope of ['earlier', 'all'] as const) {
      const removed = removeThinkingInPlace(messages, scope, {
        thinking: adapter.isThinking,
        toolResult: adapter.isToolResult,
      });
      if (!removed) continue;
      adapter.onRetry(scope === 'earlier' ? 'earlier turns' : 'any turn', refused);
      try {
        return await send();
      } catch (retryError) {
        if (!adapter.isBindingError(retryError)) throw retryError;
        refused = retryError;
      }
    }
    throw refused;
  }
}
