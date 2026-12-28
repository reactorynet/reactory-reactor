import {
  planMarkers, resetPromptCacheUpdate, savePromptCacheUpdate, stateAfter,
  type MarkerPlan, type PromptCacheState, type WireMessage,
} from '../promptCacheMarkers';

const KEY = 'anthropic/claude-opus-4-8';
const LONG = { key: KEY, ttl: '5m' as const, anchors: [300_000, 600_000] };
const SHORT = { ...LONG, anchors: [] as number[] };
const rules = { cacheable: (block: any) => block.type !== 'thinking' };
const HEAD = 20_000;
/** Real tokens per estimated token, so that a plan built on estimates alone would be off. */
const RATIO = 1.3;

let serial = 0;
/** A message of about this many real tokens, different from every other. */
const message = (role: string, tokens: number): WireMessage => {
  const id = `#${serial++}:`;
  return { role, content: [{ type: 'text', text: id.padEnd(Math.round((tokens / RATIO) * 4), 'x') }] };
};
const step = (tokens = 10_000) => [message('assistant', 500), message('user', tokens - 500)];

/**
 * A provider that caches as documented: an entry is written at each marker, and a request reads
 * the longest entry at a marker or up to 20 positions before it.
 */
class Provider {
  private entries = new Set<string>();
  state: PromptCacheState | undefined;
  lastPlan!: MarkerPlan;

  send(messages: WireMessage[], caching: any = LONG, headMarkers = 1) {
    const plan = planMarkers({ messages, headTokens: HEAD / RATIO, headMarkers, caching, state: this.state, rules });
    const positions = messages.flatMap((m, mi) => (m.content as any[]).map((block, bi) => ({ mi, bi, block, role: m.role })));
    let prefix = '';
    let tokens = HEAD;
    const at = positions.map(({ mi, bi, block, role }) => {
      prefix += `|${role}${JSON.stringify(block).slice(0, 60)}${JSON.stringify(block).length}`;
      tokens += Math.round((JSON.stringify(block).length / 4) * RATIO);
      return { mi, bi, prefix, tokens };
    });
    const marked = plan.markers.map((marker) => at.findIndex((p) => p.mi === marker.message && p.bi === marker.block));
    let read = 0;
    for (const index of marked) {
      for (let i = index; i >= 0 && i > index - 20; i--) {
        if (this.entries.has(at[i].prefix)) { read = Math.max(read, at[i].tokens); break; }
      }
    }
    for (const index of marked) this.entries.add(at[index].prefix);
    const prompt = at.length ? at[at.length - 1].tokens : HEAD;
    this.lastPlan = plan;
    this.state = stateAfter(this.state, KEY, plan, { promptTokens: prompt, read, written: prompt - read });
    return { prompt, read, plan, markerTokens: marked.map((index) => at[index].tokens), total: headMarkers + plan.markers.length };
  }
}

const kinds = (plan: MarkerPlan) => plan.markers.map((marker) => marker.kind);

describe('planMarkers', () => {
  it('marks the last message, and the previous one once there is one', () => {
    const provider = new Provider();
    const conversation = [message('user', 1_000)];
    expect(kinds(provider.send(conversation).plan)).toEqual(['tail']);
    conversation.push(...step());
    expect(kinds(provider.send(conversation).plan)).toEqual(['previous', 'tail']);
  });

  it('follows a conversation to 940k tokens: never more than four markers, and always reading the last request', () => {
    const provider = new Provider();
    const conversation = [message('user', 1_000)];
    const seen = { below300: new Set<string>(), to600: new Set<string>(), above600: new Set<string>() };
    let previousPrompt = 0;
    const pinned = new Map<number, string>();
    for (;;) {
      const { prompt, read, plan, total } = provider.send(conversation);
      expect(total).toBeLessThanOrEqual(4);
      expect(read).toBe(previousPrompt);
      previousPrompt = prompt;
      // Allow a step for the size to be measured, at each side of a threshold.
      if (prompt < 290_000) seen.below300.add(kinds(plan).join());
      else if (prompt > 330_000 && prompt < 590_000) seen.to600.add(kinds(plan).join());
      else if (prompt > 630_000) seen.above600.add(kinds(plan).join());
      for (const anchor of plan.anchors) {
        // Once placed, an anchor stays where it is.
        expect(pinned.get(anchor.threshold) ?? anchor.hash).toBe(anchor.hash);
        pinned.set(anchor.threshold, anchor.hash);
      }
      if (prompt > 940_000) break;
      conversation.push(...step());
    }
    expect([...seen.below300]).toEqual(['tail', 'previous,tail']);
    expect([...seen.to600]).toEqual(['anchor,previous,tail']);
    expect([...seen.above600]).toEqual(['anchor,anchor,tail']);

    const { markerTokens } = provider.send(conversation);
    expect(markerTokens[0]).toBeGreaterThanOrEqual(300_000);
    expect(markerTokens[0]).toBeLessThan(330_000);
    expect(markerTokens[1]).toBeGreaterThanOrEqual(600_000);
    expect(markerTokens[1]).toBeLessThan(630_000);
  });

  it('loses little when something near the end changes', () => {
    const grown = () => {
      const provider = new Provider();
      const conversation = [message('user', 1_000)];
      while (provider.send(conversation).prompt < 700_000) conversation.push(...step());
      return { provider, conversation };
    };
    // A small change: an earlier tail is within the provider's look-back.
    const small = grown();
    small.conversation.splice(-3, 3, message('user', 9_000));
    expect(small.provider.send(small.conversation).read).toBeGreaterThan(670_000);

    // More new blocks than the look-back covers: the 600k anchor is what is left.
    const large = grown();
    large.conversation.splice(-6, 6, ...Array.from({ length: 30 }, (_, i) => message(i % 2 ? 'assistant' : 'user', 1_000)));
    const changed = large.provider.send(large.conversation);
    expect(changed.read).toBeGreaterThanOrEqual(600_000);
    expect(changed.read).toBeLessThan(630_000);
    expect(kinds(changed.plan)).toEqual(['anchor', 'anchor', 'tail']);
  });

  it('drops only the anchors that a change comes before', () => {
    const provider = new Provider();
    const conversation = [message('user', 1_000)];
    while (provider.send(conversation).prompt < 700_000) conversation.push(...step());
    const [low, high] = provider.lastPlan.anchors;
    conversation[Math.floor(conversation.length / 2) + 10] = message('user', 9_500);
    const { plan, read } = provider.send(conversation);
    expect(plan.anchors[0]).toEqual(low);
    expect(plan.anchors[1].hash).not.toBe(high.hash);
    expect(read).toBeGreaterThanOrEqual(300_000);
  });

  it('places both anchors again right after a compaction, near their thresholds', () => {
    const provider = new Provider();
    let conversation = [message('user', 1_000)];
    while (provider.send(conversation).prompt < 940_000) conversation.push(...step());
    // What the reset leaves behind.
    provider.state = { epoch: 1, key: provider.state!.key, ratio: provider.state!.ratio };
    conversation = [message('user', 1_000), ...conversation.slice(-126)];
    const first = provider.send(conversation);
    expect(first.prompt).toBeGreaterThan(640_000);
    expect(kinds(first.plan)).toEqual(['anchor', 'anchor', 'tail']);
    expect(Math.abs(first.markerTokens[0] - 300_000)).toBeLessThan(15_000);
    expect(Math.abs(first.markerTokens[1] - 600_000)).toBeLessThan(15_000);
    conversation.push(...step());
    expect(provider.send(conversation).read).toBe(first.prompt);
    expect(provider.lastPlan.anchors).toEqual(first.plan.anchors);
  });

  it('gives a model without a long context no anchors', () => {
    const provider = new Provider();
    const conversation = [message('user', 1_000)];
    while (provider.send(conversation, SHORT).prompt < 400_000) conversation.push(...step());
    expect(kinds(provider.lastPlan)).toEqual(['previous', 'tail']);
  });

  it.each([1, 2, 3, 4, 5])('stays within four markers when the request already carries %i', (headMarkers) => {
    const provider = new Provider();
    const conversation = [message('user', 1_000)];
    let sent = provider.send(conversation, LONG, headMarkers);
    while (sent.prompt < 700_000) {
      conversation.push(...step());
      sent = provider.send(conversation, LONG, headMarkers);
    }
    expect(sent.plan.markers.length).toBe(Math.max(0, 4 - headMarkers));
    // The tail is worth the most, then the furthest anchor.
    expect(kinds(sent.plan)).toEqual({ 1: ['anchor', 'anchor', 'tail'], 2: ['anchor', 'tail'], 3: ['tail'] }[headMarkers] ?? []);
  });

  it('orders one-hour markers before five-minute ones, as the provider requires', () => {
    const provider = new Provider();
    const conversation = [message('user', 1_000)];
    while (provider.send(conversation, { ...LONG, ttl: '1h' }).prompt < 700_000) {
      conversation.push(...step());
      const ttls = provider.lastPlan.markers.map((marker) => marker.ttl).join();
      expect(ttls).toMatch(/^(1h,)*5m(,5m)*$/);
    }
    expect(provider.lastPlan.markers.map((marker) => marker.ttl)).toEqual(['1h', '1h', '5m']);
  });

  it('never marks a block that may not carry a marker', () => {
    const messages = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'thinking', thinking: 'hm' }] },
    ];
    const plan = planMarkers({ messages, headTokens: 0, headMarkers: 1, caching: LONG, rules });
    expect(plan.markers).toEqual([{ message: 1, block: 0, kind: 'tail', ttl: '5m' }]);
    expect(planMarkers({ messages: [], headTokens: 0, headMarkers: 1, caching: LONG, rules }).markers).toEqual([]);
  });

  it('ignores pointers of another provider or model', () => {
    const provider = new Provider();
    const conversation = [message('user', 1_000), ...step()];
    provider.send(conversation);
    const plan = planMarkers({
      messages: [...conversation, ...step()], headTokens: HEAD, headMarkers: 1, rules, state: provider.state, caching: { ...LONG, key: 'other/model' },
    });
    expect(kinds(plan)).toEqual(['tail']);
    expect(plan.ratio).toBe(1);
  });

  it('counts a picture by what it costs, not by the length of its data', () => {
    const picture = (data: any) => planMarkers({
      messages: [{ role: 'user', content: [{ type: 'image', source: data }] }], headTokens: 0, headMarkers: 1, caching: LONG, rules,
    }).estimate;
    expect(picture({ data: 'A'.repeat(4_000_000) })).toBeLessThan(3_000);
    expect(picture({ bytes: Buffer.alloc(3_000_000) })).toBeLessThan(3_000);
  });
});

describe('stored state', () => {
  const plan = planMarkers({ messages: [message('user', 1_000)], headTokens: 10, headMarkers: 1, caching: LONG, rules });
  const usage = { promptTokens: 1_000, read: 0, written: 1_000 };

  it('is written only when no reset happened since it was loaded', () => {
    expect(savePromptCacheUpdate('c1', stateAfter(undefined, KEY, plan, usage)).filter)
      .toEqual({ _id: 'c1', 'promptCache.epoch': { $in: [0, null] } });
    const later = savePromptCacheUpdate('c1', stateAfter({ epoch: 3 }, KEY, plan, usage));
    expect(later.filter).toEqual({ _id: 'c1', 'promptCache.epoch': 3 });
    expect(later.update.$set).toMatchObject({ 'promptCache.epoch': 3, 'promptCache.key': KEY, 'promptCache.anchors': [] });
    expect(later.update.$set['promptCache.tail']).toMatchObject({ hash: plan.tail!.hash, promptTokens: 1_000 });
  });

  it('is reset by raising the epoch and removing every message pointer', () => {
    const update = resetPromptCacheUpdate('compacted', new Date(0));
    expect(update).toEqual({
      $inc: { 'promptCache.epoch': 1 },
      $unset: { 'promptCache.anchors': 1, 'promptCache.tail': 1 },
      $set: { 'promptCache.lastReset': { reason: 'compacted', at: new Date(0) } },
    });
  });
});
