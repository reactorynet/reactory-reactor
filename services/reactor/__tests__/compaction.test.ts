import { describe, it, expect } from "@jest/globals";
import {
  buildCompactionTranscript,
  COMPACTION_SUMMARY_MARKER,
  compactionTranscriptCharBudget,
  isCompactionSummary,
  looksBinaryText,
  planHistoryReduction,
  scrubBinaryText,
  scrubBinaryValue,
  withCompactionSummaries,
} from "../compaction";

/**
 * The compaction rules, without a database or a provider.
 *
 * The case these tests are built around is a real session: one request, then 213 tool-using
 * steps whose estimate passed the 650,000-token target. The old selection kept the newest
 * messages that fitted, found no user message among them, dropped them all, and left the
 * session with its system prompt and nothing else.
 */

type Msg = { id: string; role: string; tokens: number; tool_calls?: Array<{ id: string }>; tool_call_id?: string };

const user = (id: string, tokens = 10): Msg => ({ id, role: "user", tokens });
const assistant = (id: string, calls: string[] = [], tokens = 10): Msg => ({
  id,
  role: "assistant",
  tokens,
  tool_calls: calls.map((callId) => ({ id: callId })),
});
const tool = (callId: string, tokens = 10): Msg => ({ id: `r-${callId}`, role: "tool", tokens, tool_call_id: callId });
const estimate = (m: Msg) => m.tokens;
const ids = (list: Msg[]) => list.map((m) => m.id);

/** Every kept tool result must follow the kept assistant message that called it. */
function expectPaired(keep: Msg[]) {
  const called = new Set<string>();
  for (const m of keep) {
    if (m.role === "assistant") (m.tool_calls || []).forEach((c) => called.add(c.id));
    if (m.role === "tool") expect(called.has(m.tool_call_id as string)).toBe(true);
  }
}

describe("planHistoryReduction", () => {
  it("keeps the request and the newest steps of a turn larger than the budget", () => {
    // One request and 200 steps of 5,000 tokens each: 1,000,000 tokens against 650,000.
    const messages: Msg[] = [user("request")];
    for (let i = 0; i < 200; i++) {
      messages.push(assistant(`a${i}`, [`c${i}`], 1000), tool(`c${i}`, 4000));
    }

    const plan = planHistoryReduction(messages, 650_000, estimate);

    expect(plan.keep[0].id).toBe("request");
    expect(plan.keep[plan.keep.length - 1].id).toBe("r-c199");
    expect(plan.keptTokens).toBeLessThanOrEqual(650_000);
    expect(plan.keep.length).toBeGreaterThan(200);
    expect(plan.archive.length).toBeGreaterThan(0);
    expect(plan.overBudget).toBe(false);
    expectPaired(plan.keep);
    // The kept steps are the newest ones, contiguous up to the end.
    const firstKeptStep = plan.keep[1];
    expect(firstKeptStep.role).toBe("assistant");
    const keptFrom = messages.indexOf(firstKeptStep);
    expect(ids(plan.keep.slice(1))).toEqual(ids(messages.slice(keptFrom)));
  });

  it("never archives the newest step, even when it is over the budget on its own", () => {
    const messages = [user("u1"), assistant("a1", ["c1"]), tool("c1"), assistant("a2", ["c2"], 10), tool("c2", 900)];

    const plan = planHistoryReduction(messages, 100, estimate);

    expect(ids(plan.keep)).toEqual(["u1", "a2", "r-c2"]);
    expect(ids(plan.archive)).toEqual(["a1", "r-c1"]);
    expect(plan.overBudget).toBe(true);
  });

  it("keeps an assistant message whose tool calls are still running", () => {
    // Compaction runs after a response is stored and before its tools run.
    const messages = [user("u1", 500), assistant("a1", ["c1"], 500), tool("c1", 500), assistant("pending", ["c2", "c3"])];

    const plan = planHistoryReduction(messages, 600, estimate);

    expect(ids(plan.keep)).toEqual(["u1", "pending"]);
    expect(ids(plan.archive)).toEqual(["a1", "r-c1"]);
  });

  it("keeps whole earlier turns, newest first, once the current turn fits", () => {
    const messages = [
      user("u1", 100), assistant("a1", [], 100),
      user("u2", 100), assistant("a2", ["c2"], 100), tool("c2", 100),
      user("u3", 10), assistant("a3", [], 10),
    ];

    const plan = planHistoryReduction(messages, 350, estimate);

    expect(ids(plan.keep)).toEqual(["u2", "a2", "r-c2", "u3", "a3"]);
    expect(ids(plan.archive)).toEqual(["u1", "a1"]);
  });

  it("keeps everything when everything fits", () => {
    const messages = [user("u1"), assistant("a1", ["c1"]), tool("c1"), user("u2"), assistant("a2")];
    const plan = planHistoryReduction(messages, 1_000, estimate);
    expect(ids(plan.keep)).toEqual(ids(messages));
    expect(plan.archive).toEqual([]);
  });

  it("does not keep part of an earlier turn", () => {
    const messages = [user("u1", 10), assistant("a1", ["c1"], 10), tool("c1", 500), user("u2", 10), assistant("a2", [], 10)];
    const plan = planHistoryReduction(messages, 100, estimate);
    expect(ids(plan.keep)).toEqual(["u2", "a2"]);
  });

  it("starts the kept transcript with a step when the transcript has no user message", () => {
    // What the broken session looked like: orphaned results, then an assistant turn.
    const messages = [tool("lost1"), tool("lost2"), assistant("a1", ["c1"], 10), tool("c1", 10)];
    const plan = planHistoryReduction(messages, 25, estimate);
    expect(ids(plan.keep)).toEqual(["a1", "r-c1"]);
    expect(ids(plan.archive)).toEqual(["r-lost1", "r-lost2"]);
  });

  it("returns an empty plan for an empty transcript", () => {
    expect(planHistoryReduction([], 100, estimate)).toEqual({ keep: [], archive: [], keptTokens: 0, overBudget: false });
  });
});

describe("compaction summaries in the system prompt", () => {
  const summary = { role: "system", content: `${COMPACTION_SUMMARY_MARKER} - 2026-12-14T15:14:46Z]\n\nThe user asked for X.` };

  it("recognises a summary row by its marker", () => {
    expect(isCompactionSummary(summary)).toBe(true);
    expect(isCompactionSummary({ role: "system", content: "You are Reactor." })).toBe(false);
    expect(isCompactionSummary({ role: "user", content: summary.content })).toBe(false);
  });

  it("appends every summary to the system prompt, oldest first", () => {
    const later = { role: "system", content: `${COMPACTION_SUMMARY_MARKER} - later]\n\nThen Y.` };
    const text = withCompactionSummaries("You are Reactor.", [
      { role: "system", content: "You are Reactor." },
      summary,
      { role: "user", content: "hi" },
      later,
    ]);
    expect(text).toBe(`You are Reactor.\n\n${summary.content}\n\n${later.content}`);
  });

  it("leaves the system prompt alone when there is no summary", () => {
    expect(withCompactionSummaries("You are Reactor.\n", [{ role: "user", content: "hi" }])).toBe("You are Reactor.");
    expect(withCompactionSummaries("You are Reactor.", undefined)).toBe("You are Reactor.");
  });
});

describe("binary data in transcripts", () => {
  // A PNG decoded as UTF-8, as readFile used to return it.
  const pngAsText = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ...Array.from({ length: 400 }, (_, i) => (i * 37) % 256),
  ]).toString("utf-8");

  it("detects binary decoded as text, raw or JSON-escaped", () => {
    expect(looksBinaryText(pngAsText)).toBe(true);
    expect(looksBinaryText(JSON.stringify({ content: pngAsText }))).toBe(true);
  });

  it("does not mistake ordinary text, code or JSON for binary", () => {
    expect(looksBinaryText("const a = 1;\n\tif (a) {\n\t\treturn \"ok\";\n\t}\n".repeat(50))).toBe(false);
    expect(looksBinaryText(JSON.stringify({ stdout: "line one\nline two\n", exitCode: 0 }))).toBe(false);
    expect(looksBinaryText("Ünïcödé text — with dashes, «quotes» and emoji 🚀".repeat(20))).toBe(false);
  });

  it("replaces binary, data URLs and long base64 with notes", () => {
    expect(scrubBinaryText(pngAsText)).toMatch(/^\[binary data omitted, \d+ characters\]$/);
    const base64 = "A".repeat(600);
    expect(scrubBinaryText(`see data:image/png;base64,${base64} here`)).toBe(
      `see [embedded data omitted, ${"data:image/png;base64,".length + 600} characters] here`,
    );
    expect(scrubBinaryText(`blob ${base64}`)).toBe("blob [encoded data omitted, 600 characters]");
    expect(scrubBinaryText("short text")).toBe("short text");
  });

  it("scrubs strings inside a structured result and keeps the rest", () => {
    const scrubbed = scrubBinaryValue({ success: true, data: { content: pngAsText, metadata: { path: "/x.png", size: 412 } } });
    expect(scrubbed.data.metadata).toEqual({ path: "/x.png", size: 412 });
    expect(scrubbed.data.content).toMatch(/^\[binary data omitted/);
  });
});

describe("buildCompactionTranscript", () => {
  it("puts earlier summaries first and labels each message", () => {
    const text = buildCompactionTranscript(
      [
        { role: "user", content: "Fix the back button" },
        { role: "assistant", content: "Looking", tool_calls: [{ function: { name: "shell", arguments: '{"command":"ls"}' } }] },
        { role: "tool", tool_name: "shell", content: '{"stdout":"a.ts"}' },
      ],
      ["The user is debugging routing."],
      10_000,
    );
    expect(text.indexOf("EARLIER SUMMARY:\nThe user is debugging routing.")).toBe(0);
    expect(text).toContain("[1] USER: Fix the back button");
    expect(text).toContain('[2] ASSISTANT [called: shell({"command":"ls"})]: Looking');
    expect(text).toContain('[3] TOOL RESULT (shell): {"stdout":"a.ts"}');
  });

  it("replaces images and binary results with notes", () => {
    const png = Buffer.from(Array.from({ length: 2000 }, (_, i) => (i * 13) % 256)).toString("utf-8");
    const text = buildCompactionTranscript(
      [
        { role: "user", content: [{ type: "text", text: "What is in this?" }, { type: "image_url", image_url: { url: `data:image/png;base64,${"B".repeat(5000)}` } }] },
        { role: "tool", tool_name: "readFile", content: JSON.stringify({ success: true, data: { content: png } }) },
      ],
      [],
      10_000,
    );
    expect(text).toContain("What is in this?\n[image]");
    expect(text).toContain("[binary data omitted");
    expect(text).not.toContain("BBBB");
    expect(text).not.toMatch(/\\u0000|\u0000|�/);
  });

  it("never exceeds its character budget, keeping the start and the end", () => {
    const messages = [{ role: "user", content: "THE REQUEST" }];
    for (let i = 0; i < 441; i++) {
      messages.push({ role: "tool", content: `result ${i} `.repeat(2000) } as any);
    }
    messages.push({ role: "assistant", content: "THE LATEST STEP" });

    const text = buildCompactionTranscript(messages, [], 50_000);

    expect(text.length).toBeLessThanOrEqual(50_000);
    expect(text).toContain("THE REQUEST");
    expect(text).toContain("THE LATEST STEP");
  });

  it("sizes the transcript from the session's context window", () => {
    expect(compactionTranscriptCharBudget(1_000_000)).toBe(400_000);
    expect(compactionTranscriptCharBudget(32_000)).toBe(64_000);
    expect(compactionTranscriptCharBudget(4_000)).toBe(20_000);
    expect(compactionTranscriptCharBudget(undefined)).toBe(256_000);
  });
});
