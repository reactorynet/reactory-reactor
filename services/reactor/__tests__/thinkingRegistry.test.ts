import Service from '../ReactorProviderService';
const mockFind = jest.fn();
jest.mock('../../../models', () => ({ ReactorPostgresDataSource: { isInitialized: true, getRepository: () => ({ find: (...args:any[]) => mockFind(...args) }) } }));
function fixture(): any {
  const svc:any=Object.create(Service.prototype);
  Object.assign(svc,{providers:new Map(),dbLoaded:false,loadPromise:null,registryReadFailed:false,registryLoadedAt:0,loadedRegistryRevision:-1,context:{warn:jest.fn()}});
  return svc;
}
const entity=(name:string)=>({id:'Gateway',name,models:[{modelKey:'m',name:'Model',capabilities:[],thinkingConfig:{supported:true,control:'levels',levels:['high'],effort:'high'}}]});
afterEach(()=>jest.clearAllMocks());
test('parallel forced reads coalesce and metadata lookup canonicalizes provider',async()=>{
 let finish!:(value:any)=>void;mockFind.mockImplementationOnce(()=>new Promise(r=>{finish=r;}));
 const svc=fixture();const first=svc.ensureLoaded(true);const second=svc.ensureLoaded(true);
 expect(mockFind).toHaveBeenCalledTimes(1);finish([entity('first')]);await Promise.all([first,second]);
 expect((await svc.getProvider('gateway')).id).toBe('Gateway');
 expect((await svc.getThinkingProvider('GATEWAY')).models[0].thinking.effort).toBe('high');
 expect(mockFind).toHaveBeenCalledTimes(1);
});
test('revision changed during load causes one followup read, not old data winning',async()=>{
 let finish!:(value:any)=>void;mockFind.mockImplementationOnce(()=>new Promise(r=>{finish=r;})).mockResolvedValueOnce([entity('new')]);
 const svc=fixture();const first=svc.ensureLoaded(true);const second=svc.ensureLoaded(true);
 (Service as any).registryRevision++;finish([entity('old')]);await Promise.all([first,second]);
 expect(mockFind).toHaveBeenCalledTimes(2);expect((await svc.getProvider('gateway')).name).toBe('new');
});
test('empty read publishes empty registry without seeding YAML',async()=>{
 mockFind.mockResolvedValue([]);const svc=fixture();svc.providers.set('stale',{});await svc.ensureLoaded(true);
 expect(svc.providers.size).toBe(0);expect(svc.dbLoaded).toBe(true);
});
test('read failure does not allow stale registry authorization',async()=>{
 mockFind.mockRejectedValue(new Error('unavailable'));const svc=fixture();svc.providers.set('Gateway',entity('old'));await svc.ensureLoaded(true);expect(svc.registryReadFailed).toBe(true);
});
test('empty DB read warns about startup seeding without mutating the registry',async()=>{
 mockFind.mockResolvedValue([]);const svc=fixture();await svc.ensureLoaded(true);
 expect(svc.context.warn).toHaveBeenCalledWith(expect.stringMatching(/registry is empty.*startup seeding/));
});
