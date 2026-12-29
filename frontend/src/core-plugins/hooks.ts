import type { Dispose } from "../kernel/scope";

type Mode="broadcast"|"single"|"chain";
type Hook<T>={readonly name:string;readonly mode:Mode;readonly version:number;readonly key:symbol;readonly value?:(v:T)=>T};
type Handler<T>=(data:T,signal:AbortSignal)=>Promise<T|void>|T|void;
export type HookResult<T>={value:T;errors:string[];cancelled?:true};
export function hook<T>(name:string,mode:Mode,version=1):Hook<T>{
  return Object.freeze({name,mode,version,key:Symbol(name)});
}
type Row={id:string;priority:number;fn:Handler<unknown>;controller:AbortController};
export class Hooks{
  readonly #entries=new Map<symbol,Row[]>();
  readonly #lifecycle=new AbortController();
  on<T>(key:Hook<T>,id:string,fn:Handler<T>,priority=0):Dispose{
    if(this.#lifecycle.signal.aborted)throw Error("钩子总线已关闭");
    const rows=this.#entries.get(key.key)??[];
    if((key.mode==="single"&&rows.length)||rows.some(x=>x.id===id))throw Error("重复钩子 "+key.name);
    const row={id,priority,fn:fn as Handler<unknown>,controller:new AbortController()};
    rows.push(row);
    rows.sort((a,b)=>a.priority-b.priority||(a.id<b.id?-1:a.id>b.id?1:0));
    this.#entries.set(key.key,rows);
    return ()=>{
      if(row.controller.signal.aborted)return;
      row.controller.abort();
      const index=rows.indexOf(row);
      if(index>=0)rows.splice(index,1);
      if(!rows.length&&this.#entries.get(key.key)===rows)this.#entries.delete(key.key);
    };
  }
  // 窗口释放时中止所有已登记处理器与进行中的调用，防止离窗后滞留任务继续改写新视图。
  close(){
    if(this.#lifecycle.signal.aborted)return;
    this.#lifecycle.abort();
    for(const rows of this.#entries.values()){
      for(const row of rows)row.controller.abort();
    }
    this.#entries.clear();
  }
  async emit<T>(key:Hook<T>,value:T,timeout=1000,signal?:AbortSignal):Promise<HookResult<T>>{
    if(this.#lifecycle.signal.aborted)throw Error("钩子总线已关闭");
    if(signal?.aborted)return {value,errors:[],cancelled:true};
    const rows=[...(this.#entries.get(key.key)??[])];
    if(key.mode==="single"&&!rows.length)throw Error("缺少处理器 "+key.name);
    const errors:string[]=[];
    for(const row of rows){
      if(this.#lifecycle.signal.aborted)throw Error("钩子总线已关闭");
      if(signal?.aborted)return {value,errors,cancelled:true};
      if(row.controller.signal.aborted)continue;
      const stop=new AbortController();
      const abort=()=>stop.abort();
      const timer=setTimeout(abort,timeout);
      row.controller.signal.addEventListener("abort",abort,{once:true});
      this.#lifecycle.signal.addEventListener("abort",abort,{once:true});
      signal?.addEventListener("abort",abort,{once:true});
      try{
        const expired=new Promise<never>((_,reject)=>stop.signal.addEventListener("abort",()=>reject(Error("钩子已取消")),{once:true}));
        const task=Promise.resolve().then(()=>row.fn(value,stop.signal));
        task.catch(()=>{});
        const result=await Promise.race([expired,task]);
        if(this.#lifecycle.signal.aborted)throw Error("钩子总线已关闭");
        if(signal?.aborted)return {value,errors,cancelled:true};
        if(!stop.signal.aborted&&key.mode!=="broadcast"&&result!==undefined)value=result as T;
      }catch{
        if(this.#lifecycle.signal.aborted)throw Error("钩子总线已关闭");
        if(signal?.aborted)return {value,errors,cancelled:true};
        errors.push(row.id);
        if(key.mode==="single")throw Error("处理器调用失败 "+row.id);
      }finally{
        clearTimeout(timer);
        row.controller.signal.removeEventListener("abort",abort);
        this.#lifecycle.signal.removeEventListener("abort",abort);
        signal?.removeEventListener("abort",abort);
      }
    }
    return {value,errors};
  }
}
