import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import type { ModelThinkingSupport } from './provider-loader';
import { validateThinkingAdapter } from '../../services/reactor/thinking';
import { isBedrockGptModel } from '../../services/reactor/providers/openaiEndpoints';

/** Verified thinking capabilities shared by every provider that serves the same model. */
export interface ThinkingProfile {
  types: string[];
  models: string[];
  thinking: ModelThinkingSupport;
}

let cached: ThinkingProfile[] | undefined;

/** The profiles in thinking-profiles.yaml. Read once: they change with a release, not at runtime. */
export function loadThinkingProfiles(): ThinkingProfile[] {
  if (cached) return cached;
  try {
    const raw = fs.readFileSync(path.join(__dirname, 'thinking-profiles.yaml'), 'utf8');
    cached = (yaml.load(raw) as { profiles?: ThinkingProfile[] })?.profiles ?? [];
  } catch (error) {
    // Without profiles, models keep exactly what their own entry says.
    console.warn(`Could not read thinking-profiles.yaml: ${(error as Error)?.message}`);
    cached = [];
  }
  return cached;
}

/**
 * A model id without the parts that vary by host: Bedrock's region and vendor prefix and the
 * snapshot or version suffix. `eu.anthropic.claude-opus-5-5-v1:0` becomes `claude-opus-5-5`, and
 * `gpt-5.4-2026-03-05` becomes `gpt-5.4`.
 */
export function canonicalModelId(modelId: string): string {
  return `${modelId ?? ''}`
    .trim()
    .toLowerCase()
    .replace(/^(?:[a-z]+(?:-[a-z]+)*\.)?(?:anthropic|openai)\./, '')
    .replace(/-v\d+(?::\d+)?$/, '')
    .replace(/[-@](?:\d{8}|\d{4}-\d{2}-\d{2})$/, '');
}

/**
 * Completes a model's thinking settings from its profile. Returns the settings unchanged when an
 * administrator configured the capabilities, when no profile matches, or when the result would
 * not be valid for the model.
 *
 * @param type - The thinking protocol (`thinkingTypeFor`), not the provider's id.
 */
export function applyThinkingProfile(
  type: string,
  modelId: string,
  thinking: ModelThinkingSupport | null | undefined,
  maxOutputTokens?: number | null,
): ModelThinkingSupport | undefined {
  const own = thinking ?? undefined;
  if (own?.supported != null || own?.control != null) return own;

  const id = canonicalModelId(modelId);
  const profile = loadThinkingProfiles().find((p) => p.types.includes(type) && p.models.includes(id));
  if (!profile) return own;

  const merged: ModelThinkingSupport = { ...profile.thinking };
  if (own?.display) merged.display = own.display;
  if (own?.effort && merged.levels?.includes(own.effort)) merged.effort = own.effort;

  // Bedrock sends no thinking fields for a model whose entry says nothing about thinking. Claude
  // then does not think, so it stays off by default. GPT does, at its own default level.
  const offByDefault = own?.mode === 'none' || (own?.mode == null && type === 'bedrock' && !isBedrockGptModel(modelId));
  if (own?.defaultEnabled != null) merged.defaultEnabled = own.defaultEnabled;
  else if (offByDefault && merged.canDisable) merged.defaultEnabled = false;

  if (merged.control === 'budget' && maxOutputTokens != null) {
    merged.budgetMax = Math.min(merged.budgetMax!, maxOutputTokens - 1);
    if (merged.defaultBudget != null) merged.defaultBudget = Math.min(merged.defaultBudget, merged.budgetMax);
  }

  try {
    validateThinkingAdapter(type, modelId, merged, maxOutputTokens ?? undefined);
    return merged;
  } catch {
    return own;
  }
}
