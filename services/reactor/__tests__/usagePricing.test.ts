import {
  calculateCostUsdCents,
  effectiveRates,
  isLocalProvider,
  isSuspectZeroRate,
  extractUsage,
  resolveModelPricing,
  resolvePricingFromStatic,
  FREE_PRICING,
  LOCAL_PROVIDERS,
  type ModelPricing,
} from '../usagePricing';

/**
 * Tests for the usage-pricing honesty contract.
 *
 * The behaviour under test is not arithmetic — it is the *distinction* the old
 * implementation collapsed: a model with no known price must never be reported as
 * costing nothing. Every case below exists because getting it wrong understated
 * spend silently, which is the defect this module was written to remove.
 */
describe('usagePricing', () => {
  describe('isLocalProvider', () => {
    it('recognises the local providers whose zero cost is real', () => {
      expect(isLocalProvider('ollama')).toBe(true);
      expect(isLocalProvider('llamacpp')).toBe(true);
      expect(isLocalProvider('vllm')).toBe(true);
    });

    it('is case- and whitespace-insensitive', () => {
      expect(isLocalProvider('Ollama')).toBe(true);
      expect(isLocalProvider('  LLAMACPP  ')).toBe(true);
    });

    it('does not treat paid providers as local', () => {
      expect(isLocalProvider('google')).toBe(false);
      expect(isLocalProvider('anthropic')).toBe(false);
      expect(isLocalProvider('openai')).toBe(false);
    });

    it('treats absent or empty values as not local', () => {
      expect(isLocalProvider(undefined)).toBe(false);
      expect(isLocalProvider(null)).toBe(false);
      expect(isLocalProvider('')).toBe(false);
    });

    it('covers every provider the module declares', () => {
      for (const provider of LOCAL_PROVIDERS) {
        expect(isLocalProvider(provider)).toBe(true);
      }
    });
  });

  describe('calculateCostUsdCents', () => {
    const pricing: ModelPricing = {
      inputCostPerTokenUsdCents: 0.0002,
      outputCostPerTokenUsdCents: 0.0012,
      source: 'database',
    };

    it('prices prompt and completion tokens at their own rates', () => {
      // 1000 * 0.0002 + 500 * 0.0012 = 0.2 + 0.6 = 0.8
      expect(calculateCostUsdCents(pricing, 1000, 500)).toBe(0.8);
    });

    it('is zero for a genuinely free model', () => {
      expect(calculateCostUsdCents(FREE_PRICING, 1_000_000, 1_000_000)).toBe(0);
    });

    it('never returns a negative cost for negative input', () => {
      // A provider reporting a negative count is malformed, not a credit.
      expect(calculateCostUsdCents(pricing, -1000, -500)).toBe(0);
    });

    it('treats NaN and Infinity as zero rather than propagating them', () => {
      expect(calculateCostUsdCents(pricing, NaN, NaN)).toBe(0);
      // A non-finite count is zeroed, but the *other* half is still priced.
      // Discarding a valid count because its sibling was malformed would throw
      // away real spend, so the guard is per-value rather than per-row.
      expect(calculateCostUsdCents(pricing, Infinity, 100)).toBe(0.12);
    });

    it('rounds to the column precision (6dp) instead of drifting', () => {
      const value = calculateCostUsdCents(pricing, 3, 7);
      // 3*0.0002 + 7*0.0012 = 0.0006 + 0.0084 = 0.009
      expect(value).toBe(0.009);
      expect(String(value).split('.')[1]?.length ?? 0).toBeLessThanOrEqual(6);
    });
  });

  describe('isSuspectZeroRate', () => {
    it('flags a zero rate from a paid provider as unknown, not free', () => {
      // `xai/grok-4.5` reads this way in production: a paid provider with no
      // rates recorded. Reporting those 26 turns as costing nothing is the bug.
      const zero: ModelPricing = {
        inputCostPerTokenUsdCents: 0,
        outputCostPerTokenUsdCents: 0,
        source: 'database',
      };
      expect(isSuspectZeroRate(zero, 'xai')).toBe(true);
    });

    it('does not flag a zero rate from a local provider', () => {
      expect(isSuspectZeroRate(FREE_PRICING, 'ollama')).toBe(false);
      expect(isSuspectZeroRate(FREE_PRICING, 'llamacpp')).toBe(false);
    });

    it('does not flag a priced model', () => {
      expect(
        isSuspectZeroRate(
          {
            inputCostPerTokenUsdCents: 0.0002,
            outputCostPerTokenUsdCents: 0.0012,
            source: 'database',
          },
          'google'
        )
      ).toBe(false);
    });

    it('does not flag a model priced only on one side', () => {
      expect(
        isSuspectZeroRate(
          {
            inputCostPerTokenUsdCents: 0.0002,
            outputCostPerTokenUsdCents: 0,
            source: 'database',
          },
          'google'
        )
      ).toBe(false);
    });
  });

  describe('extractUsage', () => {
    it('reads the camelCase shape every stored envelope actually uses', () => {
      const result = extractUsage({
        usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
      });
      expect(result).toEqual({
        promptTokens: 100,
        completionTokens: 50,
        totalTokens: 150,
        cacheHitTokens: null,
        cacheMissTokens: null,
        cacheWriteTokens: null,
        cacheLongWriteTokens: null,
        source: 'provider',
      });
    });

    it('reads snake_case as well, for pre-adaption payloads', () => {
      const result = extractUsage({
        usage: { prompt_tokens: 100, completion_tokens: 50 },
      });
      expect(result.promptTokens).toBe(100);
      expect(result.completionTokens).toBe(50);
      expect(result.source).toBe('provider');
    });

    it('reads Anthropic-style input/output token names', () => {
      const result = extractUsage({
        usage: { input_tokens: 10, output_tokens: 20 },
      });
      expect(result.promptTokens).toBe(10);
      expect(result.completionTokens).toBe(20);
    });

    it('derives total from the parts when total is absent', () => {
      const result = extractUsage({ usage: { promptTokens: 7, completionTokens: 3 } });
      expect(result.totalTokens).toBe(10);
    });

    it('returns source "none" for an absent envelope rather than guessing', () => {
      // The legacy ingest script estimated counts from content length here.
      // Fabricating them is strictly worse than reporting nothing.
      expect(extractUsage(undefined)).toEqual({
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        cacheHitTokens: null,
        cacheMissTokens: null,
        cacheWriteTokens: null,
        cacheLongWriteTokens: null,
        source: 'none',
      });
      expect(extractUsage({}).source).toBe('none');
      expect(extractUsage({ usage: null }).source).toBe('none');
    });

    it('reports a nil usage object as "none", not "provider"', () => {
      const result = extractUsage({ usage: JSON.parse('null') });
      expect(result.source).toBe('none');
      expect(result.totalTokens).toBe(0);
    });
  });

  describe('cache-aware usage and pricing', () => {
    it('reads OpenAI cached_tokens from prompt_tokens_details', () => {
      const result = extractUsage({
        usage: {
          promptTokens: 1000,
          completionTokens: 100,
          prompt_tokens_details: { cached_tokens: 900 },
        },
      });
      expect(result.cacheHitTokens).toBe(900);
      // The missed half is inferred against the reported prompt total.
      expect(result.cacheMissTokens).toBe(100);
    });

    it('reads the normalised cache split the Anthropic/Google adapters emit', () => {
      // Anthropic (`cache_read_input_tokens`) and Google
      // (`cachedContentTokenCount`) normalise their split onto these camelCase
      // fields before the envelope is stored.
      const result = extractUsage({
        usage: {
          promptTokens: 1000,
          completionTokens: 100,
          totalTokens: 1100,
          cacheHitTokens: 850,
          cacheMissTokens: 150,
        },
      });
      expect(result.cacheHitTokens).toBe(850);
      expect(result.cacheMissTokens).toBe(150);
    });

    it('reads DeepSeek cache hit/miss counts', () => {
      const result = extractUsage({
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 100,
          prompt_cache_hit_tokens: 800,
          prompt_cache_miss_tokens: 200,
        },
      });
      expect(result.cacheHitTokens).toBe(800);
      expect(result.cacheMissTokens).toBe(200);
    });

    it('bills cache-hit tokens at the hit rate and the rest at the miss rate', () => {
      // DeepSeek Flash off-peak: $0.003/1M hit, $0.14/1M miss, $0.60/1M output.
      const pricing: ModelPricing = {
        inputCostPerTokenUsdCents: 0.000014,
        outputCostPerTokenUsdCents: 0.00006,
        cacheHitCostPerTokenUsdCents: 0.0000003,
        cacheMissCostPerTokenUsdCents: 0.000014,
        source: 'history',
      };
      const expected = 900 * 0.0000003 + 100 * 0.000014 + 100 * 0.00006;
      expect(
        calculateCostUsdCents(pricing, 1000, 100, { hitTokens: 900, missTokens: 100 })
      ).toBeCloseTo(expected, 6);
    });

    it('charges every prompt token at the miss rate when no split is reported', () => {
      const pricing: ModelPricing = {
        inputCostPerTokenUsdCents: 0.000014,
        outputCostPerTokenUsdCents: 0.00006,
        cacheHitCostPerTokenUsdCents: 0.0000003,
        source: 'history',
      };
      // No split -> the conservative choice, never a silent discount.
      expect(calculateCostUsdCents(pricing, 1000, 0)).toBeCloseTo(1000 * 0.000014, 6);
    });

    it('falls back to the miss rate for a model with no cache-hit rate', () => {
      const pricing: ModelPricing = {
        inputCostPerTokenUsdCents: 0.0002,
        outputCostPerTokenUsdCents: 0.0012,
        source: 'database',
      };
      expect(effectiveRates(pricing).cacheHitCents).toBe(0.0002);
    });
  });

  describe('cache writes', () => {
    // Claude Opus 4.8 list price, in cents per token: $5 input, $6.25 write, $0.50 read, $25 output.
    const opus: ModelPricing = {
      inputCostPerTokenUsdCents: 0.0005,
      outputCostPerTokenUsdCents: 0.0025,
      cacheHitCostPerTokenUsdCents: 0.00005,
      cacheWriteCostPerTokenUsdCents: 0.000625,
      source: 'static',
    };

    it('prices reads, writes and plain input at their own rates', () => {
      // 100k prompt: 80k read, 15k written, 5k plain; 1k output.
      // 80000*0.00005 + 15000*0.000625 + 5000*0.0005 + 1000*0.0025 = 4 + 9.375 + 2.5 + 2.5
      expect(
        calculateCostUsdCents(opus, 100_000, 1_000, { hitTokens: 80_000, missTokens: 20_000, writeTokens: 15_000 })
      ).toBe(18.375);
    });

    it('costs the same as before when nothing was written', () => {
      const split = { hitTokens: 80_000, missTokens: 20_000 };
      expect(calculateCostUsdCents(opus, 100_000, 0, { ...split, writeTokens: 0 }))
        .toBe(calculateCostUsdCents(opus, 100_000, 0, split));
    });

    it('charges 1.25x the input rate when the model has no write rate', () => {
      const { cacheWriteCostPerTokenUsdCents, ...withoutWriteRate } = opus;
      expect(effectiveRates(withoutWriteRate).cacheWriteCents).toBeCloseTo(0.000625, 10);
    });

    it('keeps a write rate of zero, which is a real price', () => {
      expect(effectiveRates({ ...opus, cacheWriteCostPerTokenUsdCents: 0 }).cacheWriteCents).toBe(0);
    });

    it('never bills more written tokens than were missed', () => {
      expect(calculateCostUsdCents(opus, 1_000, 0, { hitTokens: 900, missTokens: 100, writeTokens: 5_000 }))
        .toBeCloseTo(900 * 0.00005 + 100 * 0.000625, 6);
    });

    it('charges a one-hour write 2x the input rate', () => {
      // 1,000 written: 600 for an hour at 0.001, 400 for five minutes at 0.000625.
      expect(calculateCostUsdCents(opus, 1_000, 0, { hitTokens: 0, missTokens: 1_000, writeTokens: 1_000, longWriteTokens: 600 }))
        .toBeCloseTo(600 * 0.001 + 400 * 0.000625, 6);
      // The model's own write rate prices five-minute writes only.
      expect(calculateCostUsdCents({ ...opus, cacheWriteCostPerTokenUsdCents: 0.0009 }, 1_000, 0, { hitTokens: 0, missTokens: 1_000, writeTokens: 1_000, longWriteTokens: 600 }))
        .toBeCloseTo(600 * 0.001 + 400 * 0.0009, 6);
    });

    it('stays free on a local provider', () => {
      expect(calculateCostUsdCents(FREE_PRICING, 1_000, 10, { hitTokens: 0, missTokens: 1_000, writeTokens: 1_000 })).toBe(0);
    });

    it('reads the write count from the adapters and from OpenAI details', () => {
      expect(extractUsage({ usage: { promptTokens: 10, cacheHitTokens: 0, cacheMissTokens: 10, cacheWriteTokens: 8 } }).cacheWriteTokens).toBe(8);
      expect(extractUsage({
        usage: { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 2, cache_write_tokens: 6 } },
      })).toMatchObject({ cacheHitTokens: 2, cacheMissTokens: 8, cacheWriteTokens: 6 });
    });
  });

  describe('cache rates for a price stored in the database', () => {
    /** The first query is the price list, the second the models table. */
    const database = (...results: Array<Array<Record<string, unknown>>>) => {
      const query = jest.fn(async () => results.shift() ?? []);
      return { isInitialized: true, query } as any;
    };
    // Postgres returns NUMERIC as a string.
    const stored: Record<string, unknown> = { id: 'price-1', input: '0.00050000', output: '0.00250000', cache_hit: null, cache_miss: null, cache_write: null };

    it('come from the registry when the stored row has none', async () => {
      const { pricing, pricingId } = await resolveModelPricing(database([stored]), 'claude-opus-4-8', 'anthropic');
      expect(pricing).toMatchObject({
        source: 'history',
        cacheHitCostPerTokenUsdCents: 0.00005,
        cacheWriteCostPerTokenUsdCents: 0.000625,
      });
      expect(pricingId).toBe('price-1');
    });

    it('apply to the models table as well', async () => {
      const { pricing } = await resolveModelPricing(database([], [stored]), 'claude-opus-4-8', 'anthropic');
      expect(pricing).toMatchObject({ source: 'database', cacheHitCostPerTokenUsdCents: 0.00005 });
    });

    it('never replace a rate that is stored', async () => {
      const { pricing } = await resolveModelPricing(
        database([{ ...stored, cache_hit: '0.0000100000', cache_write: '0' }]), 'claude-opus-4-8', 'anthropic');
      expect(pricing).toMatchObject({ cacheHitCostPerTokenUsdCents: 0.00001, cacheWriteCostPerTokenUsdCents: 0 });
    });

    it('are not borrowed when the stored input price differs from the registry', async () => {
      const { pricing } = await resolveModelPricing(
        database([{ ...stored, input: '0.00040000' }]), 'claude-opus-4-8', 'anthropic');
      expect(pricing!.cacheHitCostPerTokenUsdCents).toBeNull();
      expect(pricing!.cacheWriteCostPerTokenUsdCents).toBeNull();
    });
  });

  describe('resolvePricingFromStatic', () => {
    it('carries the cache rates', () => {
      expect(resolvePricingFromStatic('claude-haiku-4-5', 'anthropic')).toMatchObject({
        cacheHitCostPerTokenUsdCents: 0.00001,
        cacheWriteCostPerTokenUsdCents: 0.000125,
      });
    });

    it('prices a model present in the provider registry', () => {
      const pricing = resolvePricingFromStatic('gemini-2.5-flash', 'google');
      expect(pricing).not.toBeNull();
      expect(pricing!.source).toBe('static');
      expect(pricing!.inputCostPerTokenUsdCents).toBeGreaterThanOrEqual(0);
    });

    it('returns null for a model the registry does not know', () => {
      // null means "unknown". It must not become 0, which would read as free.
      expect(resolvePricingFromStatic('definitely-not-a-real-model-xyz', 'google')).toBeNull();
    });

    it('returns null for an absent model id', () => {
      expect(resolvePricingFromStatic(null, 'google')).toBeNull();
      expect(resolvePricingFromStatic('', 'google')).toBeNull();
      expect(resolvePricingFromStatic(undefined, 'google')).toBeNull();
    });

    it('does not borrow another provider rates for the same model id', () => {
      // `gpt-4` exists under both openai (priced) and azure-openai (unpriced).
      // Applying openai's rates to an azure-openai turn would be wrong.
      const azure = resolvePricingFromStatic('gpt-4', 'azure-openai');
      if (azure) {
        expect(azure.inputCostPerTokenUsdCents).toBe(0);
      }
    });
  });
});
