import { describe, expect, it } from "@jest/globals";
import { orderToolResultsAfterCalls } from "../toolResultOrder";

const user = (content: string): any => ({ role: "user", content });
const asks = (...ids: string[]): any => ({
  role: "assistant",
  content: "",
  tool_calls: ids.map((id) => ({ id, type: "function", function: { name: id, arguments: "{}" } })),
});
const result = (id: string): any => ({ role: "tool", tool_call_id: id, content: `${id} done` });

describe("orderToolResultsAfterCalls", () => {
  it("moves a result that was stored first to just after the turn that asked for it", () => {
    const [question, early, asking, next] = [user("go"), result("a"), asks("a"), user("and then?")];
    expect(orderToolResultsAfterCalls([question, early, asking, next])).toEqual([question, asking, early, next]);
  });

  it("keeps the results of one turn in the order they arrived", () => {
    const [first, asking, second] = [result("b"), asks("a", "b"), result("a")];
    expect(orderToolResultsAfterCalls([first, asking, second])).toEqual([asking, first, second]);
  });

  it("reads ids from tool_results as well", () => {
    const early: any = { role: "tool", content: "", tool_results: [{ tool_call_id: "a", content: "ok" }] };
    const asking = asks("a");
    expect(orderToolResultsAfterCalls([early, asking])).toEqual([asking, early]);
  });

  it("returns the same array when nothing is out of place", () => {
    const history = [user("go"), asks("a"), result("a"), user("thanks")];
    expect(orderToolResultsAfterCalls(history)).toBe(history);
  });

  it("leaves a result alone when no turn asked for it", () => {
    const history = [user("go"), result("unknown"), asks("a"), result("a")];
    expect(orderToolResultsAfterCalls(history)).toBe(history);
  });

  it("copes with empty entries", () => {
    const history: any[] = [undefined, null, {}, { role: "assistant" }, { role: "tool" }];
    expect(orderToolResultsAfterCalls(history)).toBe(history);
  });
});
