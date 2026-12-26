import { buildThinkingSnapshot, applyThinkingSnapshot, resumeThinkingSnapshot } from '../thinkingSnapshot';
import { legacyThinkingSupport } from '../legacyThinking';
const mockLoad=jest.fn();
jest.mock('../../../ai/providers/provider-loader',()=>({loadProviders:()=>mockLoad(),resolveThinkingSupport:(m:any)=>m.thinking??{mode:'none'}}));
beforeEach(()=>mockLoad.mockReturnValue([]));
test('metadata-free resumed snapshot freezes actual legacy YAML effort',()=>{
 mockLoad.mockReturnValue([{id:'gateway',models:[{id:'m',thinking:{mode:'adaptive',effort:'high',display:'summarized'}}]}]);
 const snapshot=buildThinkingSnapshot({turnId:'t',providerId:'gateway',modelId:'m',type:'anthropic'});
 mockLoad.mockReturnValue([{id:'gateway',models:[{id:'m',thinking:{mode:'adaptive',effort:'low'}}]}]);
 const resumed=applyThinkingSnapshot(undefined,resumeThinkingSnapshot(snapshot,'gateway','m','t'));
 expect(resumed.resolvedThinking).toMatchObject({output_config:{effort:'high'},thinking:{type:'adaptive',display:'summarized'}});
});
test('legacy lookup is provider scoped, never another provider model with same id',()=>{
 mockLoad.mockReturnValue([{id:'other',models:[{id:'m',thinking:{mode:'adaptive',effort:'high'}}]}]);
 expect(legacyThinkingSupport('anthropic','gateway','m')).toEqual({mode:'none'});
});
test.each(['openai','google','ollama'])('non-anthropic legacy %s remains provider native',type=>expect(legacyThinkingSupport(type,'p','m')).toBeUndefined());
test('no metadata family fallback is recorded without advertising editable levels',()=>{
 const snap=buildThinkingSnapshot({turnId:'t',providerId:'p',modelId:'claude-opus-4-8',type:'anthropic'});
 expect(snap.metadata).toMatchObject({mode:'adaptive'});expect(snap.metadata?.supported).toBeUndefined();expect(snap.resolvedThinking).toMatchObject({output_config:{effort:'high'}});
});
test('legacy budget constraints frozen',()=>{const snap=buildThinkingSnapshot({turnId:'t',providerId:'p',modelId:'claude-sonnet-4-5',type:'anthropic',persona:{thinkingBudget:8192},config:{maxTokens:16000}});expect(snap.resolvedThinking?.thinking.budget_tokens).toBe(8192);});
test('legacy small output fails instead of building invalid budget',()=>expect(()=>buildThinkingSnapshot({turnId:'t',providerId:'p',modelId:'claude-sonnet-4-5',type:'anthropic',config:{maxTokens:500}})).toThrow(/final output/));
test('non-Anthropic Bedrock default never emits Anthropic thinking fields',()=>{
 const snap=buildThinkingSnapshot({turnId:'t',providerId:'bedrock',modelId:'amazon.ergo',type:'bedrock'});
 expect(snap.resolvedThinking).toEqual({});
});
test('unknown legacy Anthropic sends no thinking field while freezing mode none',()=>{
 const snap=buildThinkingSnapshot({turnId:'t',providerId:'p',modelId:'unknown',type:'anthropic'});
 expect(snap.metadata).toEqual({mode:'none'});expect(snap.resolvedThinking).toEqual({});
});
