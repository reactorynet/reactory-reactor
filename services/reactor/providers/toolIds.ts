/**
 * Ids for tool calls and results that were stored without one, as some local models return them.
 *
 * Claude and OpenAI pair a result with its call by id, and a call or result that pairs with
 * nothing is dropped from the request. Gemini drops a result without one. So the two must get the same id, and it must be the same
 * in every request, or the provider cannot reuse what it cached.
 */

/** The same for as long as the message is; the index is only used for a message without an id. */
export function fallbackToolId(message: any, index: number, position: number): string {
  const id = String(message?.id ?? message?._id ?? '').replace(/[^A-Za-z0-9_-]/g, '');
  return `call_${(id || `m${index}`).slice(0, 48)}_${position}`;
}

const idOf = (entry: any): string | undefined => entry?.id || entry?.tool_call_id || undefined;
const callName = (call: any): string | undefined => call?.function?.name || call?.name;

/**
 * Fills in missing ids. A result without one answers the calls of the assistant message before
 * it that have none either: the first with the same tool name, else the first. Messages that
 * need nothing are returned as they are, and stored ones are never changed.
 */
export function completeToolIds<T>(history: T[]): T[] {
  /** Calls of the latest assistant message that got a generated id and have no result yet. */
  let waiting: Array<{ id: string; name?: string }> = [];
  const answer = (name: string | undefined): string | undefined => {
    const named = name ? waiting.findIndex((call) => call.name === name) : -1;
    return waiting.splice(named < 0 ? 0 : named, 1)[0]?.id;
  };

  return (history || []).map((item, index) => {
    const message = item as any;
    if (message?.role === 'assistant') {
      waiting = [];
      if (!message.tool_calls?.some?.((call: any) => !idOf(call))) return item;
      const tool_calls = message.tool_calls.map((call: any, position: number) => {
        if (idOf(call)) return call;
        const id = fallbackToolId(message, index, position);
        waiting.push({ id, name: callName(call) });
        return { ...call, id };
      });
      return { ...message, tool_calls };
    }

    const results: any[] = Array.isArray(message?.tool_results) ? message.tool_results : [];
    if (message?.role !== 'tool' && results.length === 0) return item;
    // The id on the message is that of its only result.
    const own = message.tool_call_id || undefined;
    const known = (result: any) => result?.tool_call_id || result?.id || (results.length === 1 ? own : undefined);
    if (results.length > 0 ? results.every((result) => result?.tool_call_id || result?.id) : own) return item;

    const idFor = (name: string | undefined, position: number) => answer(name) ?? fallbackToolId(message, index, position);
    if (results.length === 0) return { ...message, tool_call_id: idFor(message.tool_name, 0) };
    const tool_results = results.map((result, position) => (result?.tool_call_id || result?.id
      ? result
      : { ...result, tool_call_id: known(result) ?? idFor(result?.tool_name || result?.name || message.tool_name, position) }));
    return { ...message, tool_results, ...(own || tool_results.length > 1 ? {} : { tool_call_id: tool_results[0].tool_call_id }) };
  });
}
