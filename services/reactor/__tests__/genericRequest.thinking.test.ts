import Service from '../ReactorMessageProcessingService';
describe('generic request conversation routing contract',()=>{
 function fixture(){
  const sendMessage=jest.fn().mockResolvedValue({__typename:'ReactorChatMessage',sessionId:'created',content:'answer'});
  const adapter={adaptResponse:jest.fn(x=>({adapted:x}))};
  const context:any={getService:jest.fn(()=>({sendMessage})),error:jest.fn()};
  const svc:any=Object.create(Service.prototype);svc.context=context;
  svc.applyTemplateParameters=jest.fn(()=> 'rendered');svc.applyProcessingOptions=jest.fn(async(x:any)=>x);
  svc.capabilityService={routeRequest:jest.fn(async()=>({id:'openai'}))};svc.providerService={getAdapter:jest.fn(async()=>adapter)};
  svc.openaiService={chat:jest.fn()};return{svc,sendMessage,adapter};
 }
 test('explicitly delegates new session creation/persistence to conversation service, returns normalized response untouched',async()=>{
  const {svc,sendMessage,adapter}=fixture();const config={thinking:{effort:'high'}};
  const response=await svc.processGenericRequest({messageTemplate:'x',processingOptions:{},routing:{}},{personaId:'p',providerConfig:config});
  expect(sendMessage).toHaveBeenCalledWith({message:'rendered',chatSessionId:undefined,personaId:'p',providerId:'openai',providerConfig:config});
  expect(response).toMatchObject({sessionId:'created',content:'answer'});expect(adapter.adaptResponse).not.toHaveBeenCalled();expect(svc.openaiService.chat).not.toHaveBeenCalled();
 });
 test('existing session is preserved and errors are not re-adapted',async()=>{
  const {svc,sendMessage,adapter}=fixture();sendMessage.mockResolvedValue({__typename:'ReactorErrorResponse',message:'denied'});
  expect(await svc.processGenericRequest({}, {personaId:'p'}, 'existing')).toMatchObject({__typename:'ReactorErrorResponse'});
  expect(sendMessage.mock.calls[0][0].chatSessionId).toBe('existing');expect(adapter.adaptResponse).not.toHaveBeenCalled();
 });
 test('legacy raw response is adapted once and transport failure is reported',async()=>{
  const {svc,sendMessage,adapter}=fixture();sendMessage.mockResolvedValue({content:'raw'});
  expect(await svc.processGenericRequest({},{})).toEqual({adapted:{content:'raw'}});expect(adapter.adaptResponse).toHaveBeenCalledTimes(1);
  sendMessage.mockRejectedValue(new Error('failed'));expect(await svc.processGenericRequest({},{})).toMatchObject({code:'PROCESSING_ERROR',message:'failed'});
 });
});
