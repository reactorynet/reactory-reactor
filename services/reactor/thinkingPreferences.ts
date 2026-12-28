import { buildThinkingSnapshot, SavedThinkingPreferenceError } from './thinkingSnapshot';
import { thinkingOwnerScope } from './thinkingAccess';
import { healOrphanedThinkingTurn, logLockEvent } from './thinkingTurnLock';
import type { EffectiveThinking } from './thinking';
import ReactorConversationModel from '../../models/ReactorChatState';
import type ReactorProviderService from './ReactorProviderService';
import { cleanThinkingPreference, preferenceFor, type ThinkingPreference, type ThinkingEntry } from './thinking';

export async function thinkingModel(context: any, providerId: string, modelId: string) {
  const service = context.getService('reactor.ReactorProviderService@1.0.0') as ReactorProviderService;
  const provider = await service.getThinkingProvider(providerId);
  await service.assertModelAccess(providerId, modelId);
  const model = provider?.models.find(m => m.id === modelId);
  if (!provider || !model) throw new Error('Thinking configuration: provider/model unavailable');
  const routed = await service.resolveServiceType(providerId);
  const type = ['anthropic', 'bedrock', 'google', 'ollama'].includes(routed) ? routed : 'openai';
  return { provider, model, type };
}

export async function getThinkingPreference(context: any, id: string, providerId: string, modelId: string): Promise<ThinkingPreference> {
  const conversation = await ReactorConversationModel.findOne(thinkingOwnerScope(context, id), { thinkingPreferences: 1 }).lean().exec();
  if (!conversation) throw new Error('Conversation not found');
  return preferenceFor(conversation.thinkingPreferences, (await thinkingModel(context, providerId, modelId)).provider.id, modelId);
}
export async function setThinkingPreference(context: any, id: string, providerId: string, modelId: string, value: ThinkingPreference): Promise<boolean> {
  const filter = thinkingOwnerScope(context, id);
  let conversation = await ReactorConversationModel.findOne(filter, { processing: 1, thinkingTurnLock: 1, personaId: 1 }).lean().exec();
  if (!conversation) throw new Error('Conversation not found');
  if (conversation.processing || conversation.thinkingTurnLock) {
    // Settings edits are gated on the same durable turn lock a send is, so a worker
    // killed mid-turn blocks them too (the 2026-12-28 incident). Clear a lock whose
    // worker is provably gone — the same death proof admin recovery requires, never
    // by age — then re-read; a lock that cannot be proved dead is refused as before.
    if (conversation.thinkingTurnLock) {
      const heal = await healOrphanedThinkingTurn(filter);
      if (heal.cleared) {
        // A self-heal stands in for an ADMIN incident operation, so say so: which
        // conversation, which descriptor and on what proof it went.
        logLockEvent(context, 'warn', 'Cleared an orphaned thinking turn lock before changing thinking settings', {
          chatSessionId: id,
          lockToken: heal.lock?.token ?? null,
          host: heal.lock?.host ?? null,
          pid: heal.lock?.pid ?? null,
          proof: heal.proof,
        }, 'thinkingPreferences.setThinkingPreference');
        conversation = await ReactorConversationModel.findOne(filter, { processing: 1, thinkingTurnLock: 1, personaId: 1 }).lean().exec();
        if (!conversation) throw new Error('Conversation not found');
      }
    }
    if (conversation.processing || conversation.thinkingTurnLock) {
      throw new Error('Wait for the active turn to finish before changing thinking settings');
    }
  }
  const preference = cleanThinkingPreference(value);
  const { provider, model, type } = await thinkingModel(context, providerId, modelId);
  providerId = provider.id;
  if (Object.keys(preference).length) {
    const persona = conversation.personaId ? await context.getService('reactor.AIPersonaProvider@1.0.0').getPersona(conversation.personaId) : undefined;
    buildThinkingSnapshot({ turnId: 'preference-validation', providerId, modelId, type, metadata: model.thinking,
      modelMaxTokens: model.maxOutputTokens, preference,
      persona: persona?.providerId?.toLowerCase() === providerId.toLowerCase() && persona.modelId === modelId ? persona.modelConfig : {} });
  }
  const entry: ThinkingEntry = { providerId, modelId, preference };
  // One atomic pipeline update: remove only this pair, retaining concurrent changes to other pairs.
  // $literal prevents model IDs or preference strings from being interpreted as Mongo expressions.
  const result = await ReactorConversationModel.updateOne(
    { ...filter, processing: { $ne: true }, thinkingTurnLock: null },
    [{ $set: { thinkingPreferences: { $concatArrays: [
      { $filter: { input: { $ifNull: ['$thinkingPreferences', []] }, as: 'entry', cond: { $not: [{ $and: [
        { $eq: ['$$entry.providerId', { $literal: providerId }] },
        { $eq: ['$$entry.modelId', { $literal: modelId }] },
      ] }] } } },
      { $literal: Object.keys(preference).length ? [entry] : [] },
    ] } } }],
  ).exec();
  if (!result.matchedCount) throw new Error('Conversation is busy or unavailable; settings were not saved');
  return true;
}

export async function getEffectiveThinking(context: any, id: string, providerId: string, modelId: string): Promise<EffectiveThinking> {
  const conversation = await ReactorConversationModel.findOne(thinkingOwnerScope(context, id), { thinkingPreferences: 1, personaId: 1 }).lean().exec();
  if (!conversation) throw new Error('Conversation not found');
  const { provider, model, type } = await thinkingModel(context, providerId, modelId);
  const persona = await context.getService('reactor.AIPersonaProvider@1.0.0').getPersona(conversation.personaId);
  const input = { turnId: 'effective-settings-preview', providerId: provider.id, modelId, type,
    preference: preferenceFor(conversation.thinkingPreferences, provider.id, modelId), metadata: model.thinking,
    modelMaxTokens: model.maxOutputTokens,
    persona: persona?.providerId?.toLowerCase() === provider.id.toLowerCase() && persona.modelId === modelId ? persona.modelConfig : {},
  };
  try { return buildThinkingSnapshot(input).effective; }
  catch (error) {
    if (!(error instanceof SavedThinkingPreferenceError)) throw error;
    // Read-only degradation: preserve saved preference for inspection/reset,
    // but preview inherited defaults without constructing an unusable request.
    const defaults = buildThinkingSnapshot({ ...input, preference: undefined }).effective;
    return { ...defaults, explanation: error.message };
  }
}
