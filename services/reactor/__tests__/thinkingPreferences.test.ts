import { getThinkingPreference, setThinkingPreference, thinkingModel } from '../thinkingPreferences';
import Model from '../../../models/ReactorChatState';
jest.mock('../../../models/ReactorChatState', () => ({ __esModule: true, default: { findOne: jest.fn(), updateOne: jest.fn() } }));
const find = Model.findOne as jest.Mock;
const update = Model.updateOne as jest.Mock;
const model = { id: 'm', maxOutputTokens: 16000, thinking: { supported: true, control: 'levels', levels: ['low', 'high'], effort: 'high' } };
const service = { assertModelAccess: jest.fn(), getThinkingProvider: jest.fn(), resolveServiceType: jest.fn() };
const context = { user: { _id: 'abcdef0123456789abcdef01' }, partner: { key: 'tenant-a' }, getService: () => service };
const id = '0123456789abcdef01234567';
const doc = (value: any) => find.mockReturnValue({ lean: () => ({ exec: async () => value }) });
beforeEach(() => { jest.clearAllMocks(); service.getThinkingProvider.mockResolvedValue({ id: 'gateway', providerType: 'openai', models: [model] }); service.resolveServiceType.mockResolvedValue('gateway'); doc({ processing: false }); update.mockReturnValue({ exec: async () => ({ matchedCount: 1 }) }); });
test('reads pair preference and scopes query to owner', async () => { doc({ thinkingPreferences: [{ providerId: 'gateway', modelId: 'm', preference: { effort: 'low' } }] }); expect(await getThinkingPreference(context, id, 'gateway', 'm')).toEqual({ effort: 'low' }); expect(find.mock.calls[0][0]).toEqual({ _id: id, user: context.user._id, $or: [{ clientKey: 'tenant-a' }, { clientKey: null }] }); });
test('unowned conversation is refused', async () => { doc(null); await expect(setThinkingPreference(context, id, 'gateway', 'm', {})).rejects.toThrow('not found'); expect(update).not.toHaveBeenCalled(); });
test('malformed ID is refused without querying', async () => { await expect(getThinkingPreference(context, 'bad', 'p', 'm')).rejects.toThrow('Invalid'); expect(find).not.toHaveBeenCalled(); });
test('busy updates are refused', async () => { doc({ processing: true }); await expect(setThinkingPreference(context, id, 'gateway', 'm', { effort: 'low' })).rejects.toThrow('active turn'); expect(update).not.toHaveBeenCalled(); });
test('save validates provider model then uses atomic pair update', async () => { expect(await setThinkingPreference(context, id, 'gateway', 'm', { effort: 'low' })).toBe(true); expect(service.assertModelAccess).toHaveBeenCalledWith('gateway', 'm'); expect(update.mock.calls[0][0]).toMatchObject({ user: context.user._id, thinkingTurnLock: null, processing: { $ne: true } }); expect(JSON.stringify(update.mock.calls[0][1])).toContain('$literal'); });
test('reset does not require thinking support and deletes only this pair', async () => { service.getThinkingProvider.mockResolvedValue({ id: 'gateway', models: [{ id: 'm' }] }); expect(await setThinkingPreference(context, id, 'gateway', 'm', {})).toBe(true); const pipeline = update.mock.calls[0][1]; expect(pipeline[0].$set.thinkingPreferences.$concatArrays[1]).toEqual({ $literal: [] }); });
test('invalid setting never persisted', async () => { await expect(setThinkingPreference(context, id, 'gateway', 'm', { effort: 'max' })).rejects.toThrow('allowed'); expect(update).not.toHaveBeenCalled(); });
test('race to busy fails explicitly', async () => { update.mockReturnValue({ exec: async () => ({ matchedCount: 0 }) }); await expect(setThinkingPreference(context, id, 'gateway', 'm', {})).rejects.toThrow('not saved'); });
test('gateway resolves OpenAI protocol without using provider ID as protocol', async () => { expect((await thinkingModel(context, 'gateway', 'm')).type).toBe('openai'); });
test('other providers never supply metadata for the same model ID', async () => { service.getThinkingProvider.mockResolvedValue({ id: 'gateway', models: [] }); await expect(thinkingModel(context, 'gateway', 'm')).rejects.toThrow('unavailable'); });

test('read/write use identical owner and tenant scope', async () => {
  await getThinkingPreference(context, id, 'gateway', 'm');
  const readScope = find.mock.calls[0][0];
  await setThinkingPreference(context, id, 'gateway', 'm', { effort: 'low' });
  const writeScope = update.mock.calls[0][0];
  expect(writeScope._id).toBe(readScope._id);
  expect(writeScope.user).toBe(readScope.user);
  expect(writeScope.$or).toEqual(readScope.$or);
  expect(writeScope.$or).toEqual([{ clientKey: 'tenant-a' }, { clientKey: null }]);
});
test('anonymous and missing-user contexts never reach Mongo', async () => {
  await expect(getThinkingPreference({ ...context, user: { _id: context.user._id, isAnonymous: true } }, id, 'gateway', 'm')).rejects.toThrow('Authentication');
  await expect(setThinkingPreference({ ...context, user: null }, id, 'gateway', 'm', {})).rejects.toThrow('Authentication');
  expect(find).not.toHaveBeenCalled();expect(update).not.toHaveBeenCalled();
});

import { getEffectiveThinking } from '../thinkingPreferences';
test('effective endpoint resolves saved fields + persona defaults with per-field provenance', async () => {
  doc({personaId:'agent',thinkingPreferences:[{providerId:'gateway',modelId:'m',preference:{enabled:true}}]});
  const persona={providerId:'GATEWAY',modelId:'m',modelConfig:{reasoningEffort:'low'}};
  const ctx={...context,getService:(name:string)=>name.includes('AIPersonaProvider')?{getPersona:async()=>persona}:service};
  const value=await getEffectiveThinking(ctx,id,'gateway','m');
  expect(value).toMatchObject({enabled:true,effort:'low',source:'mixed',sources:{enabled:'conversation',effort:'persona'}});
  expect(update).not.toHaveBeenCalled();
});
test('effective endpoint excludes defaults from a different persona model/provider', async () => {
  doc({personaId:'agent'});
  const ctx={...context,getService:(name:string)=>name.includes('AIPersonaProvider')?{getPersona:async()=>({providerId:'other',modelId:'m',modelConfig:{reasoningEffort:'low'}})}:service};
  expect(await getEffectiveThinking(ctx,id,'gateway','m')).toMatchObject({effort:'high',source:'model'});
});
test('effective endpoint refuses missing owner/tenant row before persona/model work',async()=>{
  doc(null);await expect(getEffectiveThinking(context,id,'gateway','m')).rejects.toThrow('not found');expect(service.getThinkingProvider).not.toHaveBeenCalled();
});
test('save partial preference validates against applicable persona budget',async()=>{
  doc({processing:false,personaId:'agent'});
  service.getThinkingProvider.mockResolvedValue({id:'gateway',models:[{id:'m',maxOutputTokens:16000,thinking:{supported:true,control:'budget',mode:'budget',budgetMin:1024,budgetMax:10000}}]});
  service.resolveServiceType.mockResolvedValue('anthropic');
  const ctx={...context,getService:(name:string)=>name.includes('AIPersonaProvider')?{getPersona:async()=>({providerId:'gateway',modelId:'m',modelConfig:{thinkingBudget:8192}})}:service};
  await expect(setThinkingPreference(ctx,id,'gateway','m',{enabled:true})).resolves.toBe(true);
});
test('read missing partner restricts scope to legacy unstamped row',async()=>{
  await getThinkingPreference({...context,partner:undefined},id,'gateway','m');expect(find.mock.calls[0][0].clientKey).toBeNull();expect(find.mock.calls[0][0]).not.toHaveProperty('$or');
});
