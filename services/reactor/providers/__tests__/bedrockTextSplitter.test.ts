import { BedrockTextSplitter, writesInlineThinkingTags } from "../bedrockTextSplitter";

/**
 * Amazon Nova writes its reasoning into the answer as <thinking> tags when tools
 * are configured. The splitter moves that text to the reasoning channel, also
 * when a tag is cut across stream chunks.
 */
describe("BedrockTextSplitter", () => {
  const feed = (chunks: string[], splitTags = true) => {
    const splitter = new BedrockTextSplitter(splitTags);
    let text = "";
    let reasoning = "";
    for (const chunk of [...chunks.map((c) => splitter.push(c)), splitter.flush()]) {
      text += chunk.text;
      reasoning += chunk.reasoning;
    }
    return { text, reasoning };
  };

  const ANSWER = "<thinking> The request needs no tools.</thinking>\n\nHello, five words!";

  it("moves the thinking block out of a complete answer", () => {
    expect(BedrockTextSplitter.split(ANSWER, true)).toEqual({
      text: "Hello, five words!",
      reasoning: " The request needs no tools.",
    });
  });

  it("handles tags cut at every possible point in a stream", () => {
    for (let i = 1; i < ANSWER.length; i++) {
      for (let j = i + 1; j < ANSWER.length; j++) {
        const result = feed([ANSWER.slice(0, i), ANSWER.slice(i, j), ANSWER.slice(j)]);
        expect(result).toEqual({ text: "Hello, five words!", reasoning: " The request needs no tools." });
      }
    }
  });

  it("does not hold back text that only looks like the start of a tag", () => {
    const splitter = new BedrockTextSplitter(true);
    expect(splitter.push("a < b and c <t")).toEqual({ text: "a < b and c ", reasoning: "" });
    expect(splitter.push("able>")).toEqual({ text: "<table>", reasoning: "" });
  });

  it("keeps an unclosed thinking block as reasoning", () => {
    expect(feed(["<thinking>still going"])).toEqual({ text: "", reasoning: "still going" });
  });

  it("leaves tags alone when splitting is off, but still drops leading blank lines", () => {
    expect(feed(["\n\n", "<thinking>x</thinking> hi"], false)).toEqual({ text: "<thinking>x</thinking> hi", reasoning: "" });
  });

  it("keeps whitespace inside the answer", () => {
    expect(feed(["Hello", " ", "world\n\nBye"], false).text).toBe("Hello world\n\nBye");
  });

  it("applies to Amazon Nova models only", () => {
    expect(writesInlineThinkingTags("eu.amazon.nova-micro-v1:0")).toBe(true);
    expect(writesInlineThinkingTags("amazon.nova-pro-v1:0")).toBe(true);
    expect(writesInlineThinkingTags("global.amazon.ergo-1.0")).toBe(false);
    expect(writesInlineThinkingTags("eu.anthropic.claude-sonnet-5-5")).toBe(false);
  });
});
