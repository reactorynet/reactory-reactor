import { acquireThinkingTurn } from '../thinkingTurnLock';
import Model from '../../../models/ReactorChatState';
import { setThinkingPreference } from '../thinkingPreferences';
import Service from '../ReactorConversationService';
jest.mock('../../../models/ReactorChatState', () => ({ __esModule: true, default: { updateOne: jest.fn(), findOne: jest.fn() } }));
const update = Model.updateOne as jest.Mock;
const find = Model.findOne as jest.Mock;
const id='0123456789abcdef01234567';
const context:any={user:{_id:'abcdef0123456789abcdef01'},partner:{key:'tenant-a'},getService:jest.fn()};
beforeEach(()=>{jest.clearAllMocks();});
describe('durable turn exclusion',()=>{
 test('CAS lock scopes owner/tenant and blocks another worker until exact holder releases',async()=>{
  let stored:any=null;
  update.mockImplementation((filter:any,change:any)=>({exec:async()=>{
   expect(filter.user).toBe(context.user._id);expect(filter.$or).toEqual([{clientKey:'tenant-a'},{clientKey:null}]);
   if(change.$set){if(stored)return{matchedCount:0}; stored=change.$set.thinkingTurnLock;return{matchedCount:1};}
   if(stored?.token===filter['thinkingTurnLock.token'])stored=null;
   return{matchedCount:1};
  }}));
  const first=await acquireThinkingTurn(context,id);
  await expect(acquireThinkingTurn(context,id)).rejects.toThrow(/busy/);
  await first.release();await first.release();
  const second=await acquireThinkingTurn(context,id);expect(second.token).not.toBe(first.token);await second.release();
 });
 test('preferences refuse turn lock even when processing is false (initial inference/backoff)',async()=>{
  find.mockReturnValue({lean:()=>({exec:async()=>({processing:false,thinkingTurnLock:{token:'turn'}})})});
  await expect(setThinkingPreference(context,id,'p','m',{})).rejects.toThrow(/active turn/);
  expect(update).not.toHaveBeenCalled();
 });
 test('sendMessage holds durable lock over the complete unlocked call and releases after error',async()=>{
  update.mockReturnValue({exec:async()=>({matchedCount:1})});
  const service:any=Object.create(Service.prototype);service.context=context;
  const releaseLocal=jest.fn();service.acquireConversationTurn=jest.fn().mockResolvedValue(releaseLocal);
  let reject!: (error:Error)=>void;
  service.sendMessageUnlocked=jest.fn(()=>new Promise((_resolve,rejectFn)=>{reject=rejectFn;}));
  const call=service.sendMessage({chatSessionId:id,message:'hello',personaId:'p'});
  for(let i=0;i<8;i++)await Promise.resolve();
  expect(update).toHaveBeenCalledTimes(1);expect(service.sendMessageUnlocked).toHaveBeenCalledTimes(1);
  reject(new Error('provider failed'));await expect(call).rejects.toThrow('provider failed');
  expect(update).toHaveBeenCalledTimes(2);expect(update.mock.calls[1][0]['thinkingTurnLock.token']).toBeTruthy();expect(releaseLocal).toHaveBeenCalledTimes(1);
 });
 test('new conversation receives durable lock token callback and releases on return',async()=>{
  update.mockReturnValue({exec:async()=>({matchedCount:1})});
  const service:any=Object.create(Service.prototype);service.context=context;
  service.sendMessageUnlocked=jest.fn(async (_args:any,created:any)=>{created(id,'new-turn');return{content:'done'};});
  await expect(service.sendMessage({message:'hi',personaId:'p'})).resolves.toEqual({content:'done'});
  expect(update.mock.calls[0][0]['thinkingTurnLock.token']).toBe('new-turn');
 });
});

import os from 'os';import {recoverOrphanThinkingTurn} from '../thinkingTurnLock';
describe('verified orphan recovery',()=>{
 afterEach(()=>jest.restoreAllMocks());
 const admin={...context,hasRole:(role:string)=>role==='ADMIN'};
 const descriptor={token:'dead-turn',pid:987654,host:os.hostname(),workerInstance:'dead-instance'};
 const row=(lock:any)=>find.mockReturnValue({lean:()=>({exec:async()=>({thinkingTurnLock:lock})})});
 test('requires admin and never probes or writes for normal user',async()=>{await expect(recoverOrphanThinkingTurn(context,id,'x')).rejects.toThrow('Administrator');expect(find).not.toHaveBeenCalled();});
 test('refuses live PID, even with an old acquiredAt',async()=>{row(descriptor);jest.spyOn(process,'kill').mockReturnValue(true);await expect(recoverOrphanThinkingTurn(admin,id,'dead-turn')).rejects.toThrow('still alive');expect(update).not.toHaveBeenCalled();});
 test('only clears exact token/worker after ESRCH death proof',async()=>{row(descriptor);jest.spyOn(process,'kill').mockImplementation(()=>{throw Object.assign(new Error('dead'),{code:'ESRCH'});});update.mockReturnValue({exec:async()=>({matchedCount:1})});await expect(recoverOrphanThinkingTurn(admin,id,'dead-turn')).resolves.toBe(true);expect(update.mock.calls[0][0]).toMatchObject({'thinkingTurnLock.token':'dead-turn','thinkingTurnLock.workerInstance':'dead-instance'});});
 test.each([{...descriptor,host:'remote'}, {...descriptor,pid:undefined}, null])('refuses unverifiable lock %p',async lock=>{row(lock);await expect(recoverOrphanThinkingTurn(admin,id,'dead-turn')).rejects.toThrow();expect(update).not.toHaveBeenCalled();});
 test('permission failure is not proof of death',async()=>{row(descriptor);jest.spyOn(process,'kill').mockImplementation(()=>{throw Object.assign(new Error('denied'),{code:'EPERM'});});await expect(recoverOrphanThinkingTurn(admin,id,'dead-turn')).rejects.toThrow('denied');expect(update).not.toHaveBeenCalled();});
});
test('failed release on a completed local turn can be recovered without stealing active work',async()=>{
 let descriptor:any;
 update.mockImplementation((_filter:any,change:any)=>({exec:async()=>{if(change.$set?.thinkingTurnLock){descriptor=change.$set.thinkingTurnLock;return{matchedCount:1};}throw new Error('temporary write failure');}}));
 const lock=await acquireThinkingTurn(context,id);await expect(lock.release()).rejects.toThrow('write failure');
 find.mockReturnValue({lean:()=>({exec:async()=>({thinkingTurnLock:descriptor})})});update.mockReturnValue({exec:async()=>({matchedCount:1})});
 const admin={...context,hasRole:()=>true};await expect(recoverOrphanThinkingTurn(admin,id,descriptor.token)).resolves.toBe(true);
});
