# Prompt caching

A provider that has seen the start of a prompt before can reuse it, which is cheaper and faster.
Reactor asks for this by default. This page says what is sent, how to change it, and how to see
whether it works.

## What is sent

| Provider | What Reactor sends | Lifetime |
|---|---|---|
| Anthropic | `cache_control` on the system prompt and on messages | 5 minutes, or 1 hour |
| Bedrock, Claude | `cachePoint` in the system prompt and in messages | 5 minutes, or 1 hour |
| Bedrock, Nova | `cachePoint` in the system prompt | 5 minutes |
| Bedrock, Ergo | `cachePoint` in the system prompt and after the tools | 30 minutes |
| Bedrock, other models | Nothing: Converse refuses it | |
| OpenAI, gpt-5.6 and later | `prompt_cache_key`, and breakpoints on the system prompt and at 300k and 600k | 30 minutes or more |
| OpenAI, earlier models | `prompt_cache_key`; the model caches on its own | Set by OpenAI |
| xAI (provider id `xai` or `x-ai`, or `providerType: xai`) | `x-grok-conv-id`; the model caches on its own | Set by xAI |
| Ollama | `keep_alive`, when `ttl` is configured. The prompt of a loaded model is reused | As long as the model stays loaded |
| Gemini, DeepSeek | Nothing: they cache on their own | Set by the provider |
| Azure OpenAI, Copilot, other endpoints | Nothing, unless `mode` is `explicit` | |

The key and the header are a hash of the conversation id.

## The four markers on Claude

Claude accepts four markers in a request.

| Conversation | 1 | 2 | 3 | 4 |
|---|---|---|---|---|
| Up to 300k tokens, or a model with less than 500k context | System prompt and tools | Previous tail | Tail | |
| 300k to 600k | System prompt and tools | 300k | Previous tail | Tail |
| 600k until compaction | System prompt and tools | 300k | 600k | Tail |

- The **tail** is the last message. It moves with every request, so each request reads what the
  previous one wrote.
- The **300k and 600k markers** stay where they are. When something near the end changes by more
  than 20 blocks, the provider still reads up to the last of them.

All of them expire together after an idle gap longer than the lifetime.

The conversation stores where the markers are, in `promptCache` (see
`services/reactor/promptCacheMarkers.ts`). Compaction and truncation clear everything except the
marker on the system prompt, which is not stored.

## Settings

On a provider or a model in `providers.yaml`, or on a model in the AI Models screen (Advanced tab).
A model's setting wins over its provider's, field by field.

```yaml
promptCaching:
  mode: auto
  ttl: 5m
  anchors: [300000, 600000]
```

`anchors` are the prompt sizes that get a fixed marker. Left out or empty, they are 300,000 and
600,000 for a model with 500,000 tokens of context or more, and none for a smaller one.

| `mode` | Meaning |
|---|---|
| `auto` | Send cache fields where the provider and model are known to accept them. The default |
| `explicit` | Send them to an endpoint Reactor does not recognise: a Claude model behind a Bedrock inference profile ARN, or an OpenAI-compatible gateway |
| `implicit` | Send none. The provider may still cache on its own |
| `off` | Send none |

`REACTOR_PROMPT_CACHING=off` turns it off for the whole server.

An endpoint that refuses a cache field gets the request again without it, and is not sent the
field again for an hour. The server log says so.

## Cost

Writing to the cache costs more than plain input: 1.25x for 5 minutes on Claude and on gpt-5.6 and
later, 2x for 1 hour on Claude. Reading costs a tenth or less. Caching saves money once about one request in
five follows the previous one within the lifetime. A tool loop does; a chat with long pauses may
not, and a one-hour lifetime may suit it better.

Set `cacheHitCostPerTokenUsdCents` and `cacheWriteCostPerTokenUsdCents` on a model so that recorded
costs are right. Without them, a read is recorded at the input cost and a write at 1.25x. The write
cost is that of a 5-minute write; a 1-hour write is always recorded at 2x the input cost.

## Is it working?

- The metric `reactor_prompt_cache_tokens_total`, with `type` `read`, `write` or `uncached`.
- `cache_hit_tokens` and `cache_write_tokens` on `reactor_conversation_messages`.
- The session log line `Prompt cache usage`, at debug level.

If reads stay at zero, the start of the prompt changes between requests. `stablePrefix.test.ts`
checks this for every provider.

## Keeping the prompt cacheable

A cache matches only an identical start, in the order tools, system prompt, messages.

- Do not put the time, a random id or anything that differs per request in a persona prompt.
  `${date}` in a persona does not render a date. It renders "see the session details at the end of
  these instructions", where each conversation states the date it started.
- Do not change or move an earlier message. A file stays with the message that attached it.
- Put what belongs to one conversation after the persona's text; see `systemSections` in
  `AIProviderBase.ts`.
