import type { ReactorConversationHistoryItem } from "../../../models/ReactorChatState";

/**
 * Moves a tool result that was stored BEFORE the assistant turn that asked for it to
 * just after that turn.
 *
 * Tool calls reach the client as they stream, and the conversation service stores the
 * asking turn when the stream has ended. A quick browser tool can therefore have its
 * result stored first. Providers reject a result without a call before it, so the
 * history builders drop it, together with the call that now has no result: the model
 * never learns that the tool ran, and may run it again.
 *
 * Returns the same array when nothing is out of place.
 */
export function orderToolResultsAfterCalls(
  history: ReactorConversationHistoryItem[],
): ReactorConversationHistoryItem[] {
  const owner = new Map<string, number>();
  history.forEach((item: any, index) => {
    if (item?.role !== "assistant") return;
    for (const call of item.tool_calls || []) {
      const id = call?.id || call?.tool_call_id;
      if (id) owner.set(id, index);
    }
  });
  const resultIds = (item: any): string[] =>
    [...(item?.tool_results || []).map((r: any) => r?.tool_call_id || r?.id), item?.tool_call_id].filter(Boolean);

  const deferred = new Map<number, ReactorConversationHistoryItem[]>();
  const kept: Array<{ item: ReactorConversationHistoryItem; index: number }> = [];
  history.forEach((item: any, index) => {
    if (item?.role === "tool") {
      const owners = resultIds(item).map((id) => owner.get(id)).filter((i): i is number => i !== undefined);
      const target = owners.length > 0 ? Math.max(...owners) : undefined;
      if (target !== undefined && target > index) {
        deferred.set(target, [...(deferred.get(target) || []), item]);
        return;
      }
    }
    kept.push({ item, index });
  });
  if (deferred.size === 0) return history;

  const ordered: ReactorConversationHistoryItem[] = [];
  for (const { item, index } of kept) {
    ordered.push(item);
    ordered.push(...(deferred.get(index) || []));
  }
  return ordered;
}
