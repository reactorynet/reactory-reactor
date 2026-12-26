import { resolveEffectiveThinking, validateThinkingAdapter, validateFinalThinkingPayload } from '../thinking';
import { buildThinkingSnapshot, applyThinkingSnapshot, resumeThinkingSnapshot } from '../thinkingSnapshot';
import { thinkingOwnerScope } from '../thinkingAccess';
import { toAnthropicParams, toOpenAIParams, toGeminiConfig, toOllamaParams, toBedrockConverseParams } from '../providers/providerConfigTranslators';
const budget: any = { supported: true, canDisable: true, mode: 'budget', control: 'budget', budgetMin: 1024, budgetMax: 32000, defaultBudget: 2048 };
const levels: any = { supported: true, mode: 'adaptive', control: 'levels', levels: ['low', 'high'], effort: 'high' };
const base = { turnId: 'turn1', providerId: 'p', modelId: 'm', type: 'anthropic', metadata: levels };
describe('QA precedence and immutable snapshot regressions', () => {
  test('partial enabled override inherits persona budget, not model budget', () => expect(resolveEffectiveThinking({ enabled: true }, undefined, {}, budget, { thinkingBudget: 8192 })).toMatchObject({ enabled: true, budgetTokens: 8192, sources: { budgetTokens: 'persona', enabled: 'turn' } }));
  test('persona true overrides model off', () => expect(resolveEffectiveThinking(undefined, undefined, {}, { ...levels, defaultEnabled: false }, { enableThinking: true })).toMatchObject({ enabled: true, effort: 'high' }));
  test('legacy per-turn effort beats saved effort', () => expect(resolveEffectiveThinking(undefined, 'high', { effort: 'low' }, levels)).toMatchObject({ effort: 'high', source: 'turn' }));
  test('invalid explicit legacy effort cannot hide behind persisted valid effort', () => expect(() => buildThinkingSnapshot({ ...base, preference: { effort: 'low' }, config: { reasoningEffort: 'bogus' } })).toThrow(/allowed/));
  test('automatic clears numeric lower priority budget', () => expect(resolveEffectiveThinking({ automatic: true }, undefined, { budgetTokens: 4096 }, budget)).toMatchObject({ automatic: true }));
  test('automatic false remains explicit while absent budget no longer inherits numeric group', () => { const value=resolveEffectiveThinking({ automatic: false }, undefined, { automatic: true }, budget); expect(value.automatic).toBe(false); expect(value.budgetTokens).toBeUndefined(); });
  test('explicit off removes inherited effort', () => { const value=resolveEffectiveThinking({ enabled: false }, undefined, {}, levels); expect(value.enabled).toBe(false); expect(value.effort).toBeUndefined(); });
  test('retry/resume reuse effective mode/display/limit despite new registry defaults', () => {
    const snapshot=buildThinkingSnapshot({ ...base, metadata: { ...levels, display: 'summarized' }, config: { maxTokens: 64000 } });
    levels.effort='low';
    const resumed=resumeThinkingSnapshot(JSON.parse(JSON.stringify(snapshot)), 'p', 'm', 'turn1');
    expect(applyThinkingSnapshot({ maxTokens: 500 }, resumed)).toMatchObject({ maxTokens: 64000, resolvedThinking: { thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: 'high' } } });
    levels.effort='high';
  });
  test('continuation model mismatch fails explicitly', () => expect(() => resumeThinkingSnapshot(buildThinkingSnapshot(base), 'other', 'm', 'turn1')).toThrow(/model changed/));
  test('snapshot carries validated large budget and its output limit', () => { const s=buildThinkingSnapshot({ ...base, type:'bedrock', modelId:'anthropic.example', metadata: budget, modelMaxTokens:64000, config:{thinking:{budgetTokens:20000}} }); expect(applyThinkingSnapshot(undefined,s)).toMatchObject({maxTokens:64000,resolvedThinking:{thinking:{budget_tokens:20000}}}); });
  test('missing metadata captures legacy fallback once rather than leaving adapter lookup mutable', () => expect(applyThinkingSnapshot(undefined,buildThinkingSnapshot({...base,modelId:'claude-opus-4-8',providerId:'unregistered-test',metadata:undefined}))).toMatchObject({modelThinking:{mode:'adaptive'},resolvedThinking:{output_config:{effort:'high'}}}));
  test('inherited thinking is suppressed for structured output; explicit conflicts fail', () => { expect(buildThinkingSnapshot({...base,config:{structuredOutput:{schema:{type:'object'}}}})).toMatchObject({resolvedThinking:{thinking:{type:'disabled'}}}); expect(()=>buildThinkingSnapshot({...base,config:{thinking:{effort:'high'},structuredOutput:{schema:{type:'object'}}}})).toThrow(/Explicit/); });
  test('unsupported default-only profile fails admin validation', () => expect(()=>validateThinkingAdapter('bedrock','amazon.ergo',{supported:true,control:'none',defaultEnabled:true})).toThrow(/control none/));
  test.each(['tool_choice','model','modelId','tools'])('raw %s cannot bypass resolved configuration',key=>expect(()=>buildThinkingSnapshot({...base,config:{raw:{[key]:'bad'}}})).toThrow(/raw/));
  test('final payload rejects invalid legacy budget instead of changing expected assertion',()=>expect(()=>validateFinalThinkingPayload('anthropic',{model:'m',max_tokens:500,thinking:{type:'enabled',budget_tokens:1024}},'m')).toThrow(/final output/));
  test('final raw forced tool and model routing rejected',()=>{expect(()=>validateFinalThinkingPayload('anthropic',{model:'m',thinking:{type:'adaptive'},tool_choice:{type:'tool',name:'x'}},'m')).toThrow(/forced/);expect(()=>validateFinalThinkingPayload('anthropic',{model:'other'},'m')).toThrow(/routing/);});
  test.each([toOpenAIParams,toGeminiConfig,toOllamaParams,toAnthropicParams,toBedrockConverseParams])('direct translator refuses unresolved new preference', fn=>expect(()=>fn({thinking:{effort:'high'}})).toThrow(/resolution/));
});
describe('settings access scope',()=>{
 const id='0123456789abcdef01234567';const user={_id:'abcdef0123456789abcdef01'};
 test('owner + tenant including only unstamped legacy rows',()=>expect(thinkingOwnerScope({user,partner:{key:'a'}},id)).toEqual({_id:id,user:user._id,$or:[{clientKey:'a'},{clientKey:null}]}));
 test('missing partner never exposes stamped foreign tenant',()=>expect(thinkingOwnerScope({user},id)).toMatchObject({clientKey:null}));
 test.each([undefined,{}, {isAnonymous:true,_id:user._id},{_id:'bad'}])('invalid user fails closed %p',u=>expect(()=>thinkingOwnerScope({user:u,partner:{key:'a'}},id)).toThrow(/Authentication/));
 test('invalid tenant fails closed',()=>expect(()=>thinkingOwnerScope({user,partner:{key:''}},id)).toThrow(/tenant/));
});
test('request true restores persona budget despite model false default',()=>expect(resolveEffectiveThinking({enabled:true},undefined,{}, {...budget,defaultEnabled:false},{thinkingBudget:8192})).toMatchObject({enabled:true,budgetTokens:8192}));
test('invalid lower-priority per-turn legacy still validated with new explicit effort',()=>expect(()=>buildThinkingSnapshot({...base,config:{reasoningEffort:'bad',thinking:{effort:'low'}}})).toThrow(/allowed/));
test('structured workflows can reset to inherited defaults without recurring conflict',()=>expect(buildThinkingSnapshot({...base,preference:{},config:{structuredOutput:{schema:{type:'object'}}}}).effective.explanation).toMatch(/Inherited/));
test('snapshot allow-list retains output contract but never raw/auth',()=>{
 const snapshot=buildThinkingSnapshot({...base,config:{raw:{testOnlyFlag:true},structuredOutput:{schema:{type:'object'}}}});
 expect(snapshot).not.toHaveProperty('raw');expect(snapshot.structuredOutput).toEqual({schema:{type:'object'}});expect(snapshot).not.toHaveProperty('providerAuthOverride');
});
test('platform anon flag is refused even with a valid account ID',()=>expect(()=>thinkingOwnerScope({user:{_id:'abcdef0123456789abcdef01',anon:true},partner:{key:'a'}},'0123456789abcdef01234567')).toThrow(/Authentication/));
import fs from 'fs';import path from 'path';import { parse, Kind } from 'graphql';
test('effective settings GraphQL contract matches frontend agreed selection',()=>{
 const doc=parse(fs.readFileSync(path.join(__dirname,'../../../graphql/schema/ReactorProviders.graphql'),'utf8'));
 const type:any=doc.definitions.find((d:any)=>d.kind===Kind.OBJECT_TYPE_DEFINITION&&d.name.value==='ReactorEffectiveThinking');
 expect(type.fields.map((f:any)=>f.name.value)).toEqual(expect.arrayContaining(['enabled','effort','budgetTokens','automatic','source','sources','explanation']));
});
test('explicit depth and automatic override inherited off',()=>{
 expect(buildThinkingSnapshot({...base,metadata:{...levels,canDisable:true,defaultEnabled:false},config:{thinking:{effort:'high'}}})).toMatchObject({effective:{enabled:true,effort:'high'},resolvedThinking:{output_config:{effort:'high'}}});
 expect(buildThinkingSnapshot({...base,type:'google',metadata:{...budget,defaultEnabled:false,supportsAutoBudget:true},config:{thinking:{automatic:true}}})).toMatchObject({effective:{enabled:true,automatic:true},resolvedThinking:{thinkingConfig:{thinkingBudget:-1}}});
});
test('resume requires originating turn and retains structured output contract',()=>{
 const s=buildThinkingSnapshot({...base,config:{structuredOutput:{name:'result',schema:{type:'object'}}}});
 expect(()=>resumeThinkingSnapshot(s,'p','m','different-turn')).toThrow(/originating/);
 expect(()=>resumeThinkingSnapshot(s,'p','m')).toThrow(/originating/);
 expect(applyThinkingSnapshot(undefined,resumeThinkingSnapshot(s,'p','m','turn1'))).toMatchObject({structuredOutput:{name:'result',schema:{type:'object'}}});
});
test.each([toOpenAIParams,toGeminiConfig,toOllamaParams,toAnthropicParams,toBedrockConverseParams])('raw model routing is rejected even without thinking override', fn=>expect(()=>fn({raw:{model:'other'}})).toThrow(/routing/));
test('toolChoice none is not a forced named tool and retains adaptive thinking',()=>{
 const s=buildThinkingSnapshot({...base,config:{toolChoice:'none'}});
 expect(s.resolvedThinking).toMatchObject({thinking:{type:'adaptive'}});
 expect(()=>validateFinalThinkingPayload('anthropic',{model:'m',thinking:{type:'adaptive'},tool_choice:{type:'none'}},'m')).not.toThrow();
});

describe('PR metadata validation matrix',()=>{
 test.each([{supported:true,control:'none',defaultEnabled:true},{supported:true,control:'none',canDisable:true}])('none rejects enablement controls clearly %p',t=>expect(()=>validateThinkingAdapter('openai','m',t as any)).toThrow(/control none cannot configure/));
 test.each(['anthropic','bedrock'])('requires explicit mode for supported %s',type=>expect(()=>validateThinkingAdapter(type,'anthropic.test',{supported:true,control:'none'})).toThrow(/explicit adaptive or budget mode/));
 test.each(['anthropic','ollama','bedrock'])('none is not a provider-native level for %s',type=>expect(()=>validateThinkingAdapter(type,'anthropic.test',{...levels,mode:'adaptive',levels:['none','low','high'],canDisable:true})).toThrow(/none is not a supported effort level/));
 test('OpenAI none remains a supported explicit off value',()=>expect(()=>validateThinkingAdapter('openai','m',{supported:true,control:'levels',levels:['none','low','high'],effort:'low',canDisable:true})).not.toThrow());
});
test('admin diagnostic GraphQL surface exposes only exact-session lock descriptor',()=>{
 const doc=parse(fs.readFileSync(path.join(__dirname,'../../../graphql/schema/ReactorProviders.graphql'),'utf8'));
 const type:any=doc.definitions.find((d:any)=>d.kind===Kind.OBJECT_TYPE_DEFINITION&&d.name.value==='ReactorThinkingTurnLock');
 expect(type.fields.map((f:any)=>f.name.value).sort()).toEqual(['acquiredAt','host','pid','token','workerInstance']);
});
