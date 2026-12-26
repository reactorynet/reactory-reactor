import { ObjectId } from 'mongodb';
import ReactorConversationModel from '../../models/ReactorChatState';
import type ReactorProviderService from './ReactorProviderService';
import { cleanThinkingPreference, preferenceFor, thinkingPayload, type ThinkingPreference, type ThinkingEntry } from './thinking';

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

function owner(context: any, id: string) {
  if (!ObjectId.isValid(id)) throw new Error('Invalid conversation ID');
  if (!context.user) throw new Error('Authentication required');
  return { _id: id, user: context.user };
}
export async function getThinkingPreference(context: any, id: string, providerId: string, modelId: string): Promise<ThinkingPreference> {
  const conversation = await ReactorConversationModel.findOne(owner(context, id), { thinkingPreferences: 1 }).lean().exec();
  if (!conversation) throw new Error('Conversation not found');
  return preferenceFor(conversation.thinkingPreferences, (await thinkingModel(context, providerId, modelId)).provider.id, modelId);
}
export async function setThinkingPreference(context: any, id: string, providerId: string, modelId: string, value: ThinkingPreference): Promise<boolean> {
  const filter = owner(context, id);
  const conversation = await ReactorConversationModel.findOne(filter, { processing: 1 }).lean().exec();
  if (!conversation) throw new Error('Conversation not found');
  if (conversation.processing) throw new Error('Wait for the active turn to finish before changing thinking settings');
  const preference = cleanThinkingPreference(value);
  const { provider, model, type } = await thinkingModel(context, providerId, modelId);
  providerId = provider.id;
  if (Object.keys(preference).length) thinkingPayload(type, modelId, model.thinking, preference, type === 'anthropic' ? Math.min(model.maxOutputTokens ?? 16000, 16000) : model.maxOutputTokens);
  const entry: ThinkingEntry = { providerId, modelId, preference };
  // One atomic pipeline update: remove only this pair, retaining concurrent changes to other pairs.
  // $literal prevents model IDs or preference strings from being interpreted as Mongo expressions.
  const result = await ReactorConversationModel.updateOne(
    { ...filter, processing: { $ne: true } },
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
