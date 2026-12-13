/**
 * Splits a model's streamed answer text into what the user should see and the
 * reasoning the model wrote inline.
 *
 * Amazon Nova models, when tools are configured, write their chain of thought
 * into the answer text as `<thinking>...</thinking>` rather than as reasoning
 * content blocks. This moves that text to the reasoning channel. Tags may be
 * split across stream chunks, so a possible partial tag at the end of a chunk is
 * held back until the next chunk (or {@link flush}) decides it.
 *
 * Leading whitespace of the visible answer is dropped (some models start with
 * blank lines, and Nova puts them after the closing tag).
 */
export class BedrockTextSplitter {
  private buffer = "";
  private inThinking = false;
  private visibleStarted = false;
  private readonly open: string;
  private readonly close: string;

  constructor(private readonly splitTags: boolean, tag = "thinking") {
    this.open = `<${tag}>`;
    this.close = `</${tag}>`;
  }

  /** Feeds one chunk; returns the visible text and reasoning it completes. */
  push(chunk: string): { text: string; reasoning: string } {
    if (!this.splitTags) return { text: this.visible(chunk), reasoning: "" };

    this.buffer += chunk;
    let text = "";
    let reasoning = "";
    for (;;) {
      const marker = this.inThinking ? this.close : this.open;
      const at = this.buffer.indexOf(marker);
      if (at >= 0) {
        const before = this.buffer.slice(0, at);
        if (this.inThinking) reasoning += before;
        else text += before;
        this.buffer = this.buffer.slice(at + marker.length);
        this.inThinking = !this.inThinking;
        continue;
      }
      // Keep a tail that could be the start of the marker.
      const hold = this.partialMarkerLength(this.buffer, marker);
      const ready = this.buffer.slice(0, this.buffer.length - hold);
      this.buffer = this.buffer.slice(this.buffer.length - hold);
      if (this.inThinking) reasoning += ready;
      else text += ready;
      break;
    }
    return { text: this.visible(text), reasoning };
  }

  /** Releases whatever is held back at the end of the turn. */
  flush(): { text: string; reasoning: string } {
    const rest = this.buffer;
    this.buffer = "";
    if (this.inThinking) return { text: "", reasoning: rest };
    return { text: this.visible(rest), reasoning: "" };
  }

  /** Splits a complete (non-streamed) answer. */
  static split(text: string, splitTags: boolean): { text: string; reasoning: string } {
    const splitter = new BedrockTextSplitter(splitTags);
    const a = splitter.push(text);
    const b = splitter.flush();
    return { text: a.text + b.text, reasoning: a.reasoning + b.reasoning };
  }

  private visible(text: string): string {
    if (this.visibleStarted || !text) return text;
    const trimmed = text.replace(/^\s+/, "");
    if (trimmed) this.visibleStarted = true;
    return trimmed;
  }

  /** Length of the longest suffix of `value` that is a proper prefix of `marker`. */
  private partialMarkerLength(value: string, marker: string): number {
    for (let n = Math.min(marker.length - 1, value.length); n > 0; n--) {
      if (value.endsWith(marker.slice(0, n))) return n;
    }
    return 0;
  }
}

/** True for models that write `<thinking>` tags into their answer (Amazon Nova). */
export function writesInlineThinkingTags(modelId: string): boolean {
  return /(^|\.)amazon\.nova-/.test(modelId);
}
