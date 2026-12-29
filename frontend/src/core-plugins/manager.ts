import { Scope, type Dispose, type Level, type Snapshot, type Token } from "../kernel/scope";

type Requirement = {id:string;major:number};
type Access = {readonly id:symbol;readonly name:string};
export interface Manifest{
  readonly id:string;
  readonly version:string;
  readonly engineRange:"^1";
  readonly scope:Level;
  readonly requires?:readonly Requirement[];
  readonly optional?:readonly Requirement[];
  readonly capabilities:readonly Access[];
}
export interface Context{
  readonly snapshot:Snapshot;
  readonly signal:AbortSignal;
  use<T>(key:Token<T>):T;
  provide<T>(key:Token<T>,service:T):void;
  defer(fn:Dispose):Dispose;
}
export interface Entry{
  manifest:Manifest;
  activate(ctx:Context):void|Dispose|Promise<void|Dispose>;
}
type Instance = {entry:Entry;stop:Dispose;locked:boolean};
const compatible=(entry:Entry|undefined,d:Requirement)=>!!entry&&Number(entry.manifest.version.split(".")[0])===d.major;

// plan-20261217-kernel：执行前完成全图检查。失败先反向释放本批，保留早先已经就绪的核心。
export class Manager{
  readonly #live=new Map<string,Instance>();
  readonly #pending=new Map<string,Instance>();
  readonly #upgrades=new Map<string,symbol>();
  readonly #scope:Scope;
  constructor(scope:Scope){
    this.#scope=scope;
    scope.defer(()=>{this.#pending.clear();this.#live.clear();this.#upgrades.clear();});
  }
  list(){
    return [...this.#live].map(([id,{entry,locked}])=>({id,locked,version:entry.manifest.version,
      missing:(entry.manifest.optional??[]).filter(d=>!compatible(this.#live.get(d.id)?.entry,d)).map(d=>d.id)}));
  }
  #plan(entries:readonly Entry[]){
    const local=new Map<string,Entry>();
    for(const entry of entries){
      const m=entry.manifest;
      if(!m.id||m.scope!==this.#scope.snapshot.level||m.engineRange!=="^1"||!/^\d+\.\d+\.\d+$/.test(m.version))
        throw Error("插件版本或作用域无效 "+m.id);
      if(this.#live.has(m.id)||this.#pending.has(m.id)||local.has(m.id))throw Error("插件重复 "+m.id);
      local.set(m.id,entry);
    }
    const plan:Entry[]=[];
    const stack=new Set<string>(),done=new Set<string>();
    const visit=(entry:Entry)=>{
      const {id,requires=[],optional=[]}=entry.manifest;
      if(done.has(id))return;
      if(stack.has(id))throw Error("循环依赖 "+id);
      stack.add(id);
      for(const d of [...requires,...optional]){
        const dep=local.get(d.id)??this.#live.get(d.id)?.entry;
        if(!compatible(dep,d)){
          if(requires.includes(d))throw Error("缺少兼容依赖 "+d.id);
          continue;
        }
        if(dep&&local.has(d.id))visit(dep);
      }
      stack.delete(id);done.add(id);plan.push(entry);
    };
    entries.forEach(visit);
    return plan;
  }

  async start(entries:readonly Entry[],locked=false){
    this.#scope.assertLive();
    const plan=this.#plan(entries);
    const batch:Array<Instance&{lease:Scope}>=[];
    const staged=new Map<symbol,{service:unknown;publish:()=>Dispose;lease:Scope}>();
    let committed=false,cancelled=false;
    const cancel=()=>{
      if(committed||cancelled)return;
      cancelled=true;
      for(let i=batch.length-1;i>=0;i--)batch[i].stop();
      staged.clear();
    };
    try{
      // plan-20261217-dot-b2v：第一次 await 之前预占整组名称和依赖。锁定核心不能在装配途中被停用。
      for(const entry of plan){
        const {id}=entry.manifest;
        const lease=new Scope(this.#scope.snapshot.level,id,this.#scope);
        const stop=this.#scope.defer(()=>{
          if(this.#live.get(id)?.stop===stop)this.#live.delete(id);
          if(this.#pending.get(id)?.stop===cancel)this.#pending.delete(id);
          lease.close();
        });
        this.#pending.set(id,{entry,locked,stop:cancel});
        batch.push({entry,lease,locked,stop});
      }
      for(const {entry,lease} of batch){
        lease.assertLive();
        const {capabilities}=entry.manifest;
        const check=(key:Access)=>{
          lease.assertLive();
          if(!capabilities.includes(key))throw Error("未授予能力 "+key.name);
        };
        const api:Context={
          snapshot:this.#scope.snapshot,signal:lease.signal,
          use:<T>(key:Token<T>)=>{
            check(key);
            const local=staged.get(key.id);
            if(!local)return this.#scope.use(key);
            local.lease.assertLive();
            if(local.service===undefined)throw Error("缺少服务 "+key.name);
            return local.service as T;
          },
          provide:<T>(key:Token<T>,service:T)=>{
            check(key);
            if(committed){lease.defer(this.#scope.provide(key,service));return;}
            if(staged.has(key.id))throw Error("重复提供服务 "+key.name);
            staged.set(key.id,{service,lease,publish:()=>this.#scope.provide(key,service)});
          },
          defer:fn=>lease.defer(fn),
        };
        const off=await entry.activate(Object.freeze(api));
        if(off)lease.defer(off);
        lease.assertLive();
      }
      this.#scope.assertLive();
      // 先同步发布私有暂存区；若与并行批次冲突，先撤本批服务再做插件回调，不能泄露半成品。
      const published:Array<{lease:Scope;off:Dispose}>=[];
      try{
        for(const row of staged.values())published.push({lease:row.lease,off:row.publish()});
      }catch(err){
        for(const row of published.reverse())row.off();
        throw err;
      }
      for(const row of published)row.lease.defer(row.off);
      for(const {entry,stop} of batch){
        const {id}=entry.manifest;
        this.#pending.delete(id);
        this.#live.set(id,{entry,locked,stop});
      }
      committed=true;staged.clear();batch.length=0;
    }catch(error){
      cancel();throw error;
    }
  }
  stop(id:string){
    const pending=this.#pending.get(id),instance=this.#live.get(id)??pending;
    if(!instance){this.#upgrades.delete(id);return;}
    if(instance.locked)throw Error("核心插件不可停用 "+id);
    // 取消未发布的入口会原子撤回整批，包括同一批的依赖者。
    if(pending){this.#upgrades.delete(id);pending.stop();return;}
    for(const item of [...this.#live.values(),...this.#pending.values()]){
      if(item.entry.manifest.requires?.some(d=>d.id===id))throw Error("仍有插件依赖 "+id);
    }
    this.#upgrades.delete(id);instance.stop();
  }
  async replace(entry:Entry){
    const id=entry.manifest.id,before=this.#live.get(id);
    this.stop(id);
    const intent=Symbol(id);
    this.#upgrades.set(id,intent);
    try{await this.start([entry]);}
    catch(error){
      // 升级出错才回退。主动停用、新升级或窗口关闭代表原授权已撤回，不能复活旧入口。
      if(before&&!this.#scope.signal.aborted&&this.#upgrades.get(id)===intent&&!this.#live.has(id)&&!this.#pending.has(id)){
        await this.start([before.entry]);
      }
      throw error;
    }finally{
      if(this.#upgrades.get(id)===intent)this.#upgrades.delete(id);
    }
  }
}
