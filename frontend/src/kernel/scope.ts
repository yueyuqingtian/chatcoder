/** plan-20261217-kernel：令牌按引用标识，解析只向父级走，切换到同编号会话也不复用代次。 */
export type Level = "app"|"window"|"workspace"|"session"|"view";
export type Dispose = () => void;
export type Token<T> = Readonly<{id:symbol; name:string; value?:(v:T)=>T}>;
export const token = <T>(name:string):Token<T> => Object.freeze({id:Symbol(name),name});
export type Snapshot = Readonly<{level:Level; key:string; generation:number}>;
let next = 0;

export class Scope {
  readonly #controller = new AbortController();
  readonly #services = new Map<symbol,unknown>();
  readonly #cleanups = new Set<Dispose>();
  readonly #parent?:Scope;
  readonly snapshot:Snapshot;
  readonly signal = this.#controller.signal;
  constructor(level:Level="app",key="app",parent?:Scope){
    this.#parent=parent;
    this.snapshot=Object.freeze({level,key,generation:++next});
    if(parent){
      const detach=parent.defer(()=>this.close());
      this.defer(detach);
    }
  }
  child(level:Level,key:string){
    this.assertLive();
    const order:Level[]=["app","window","workspace","session","view"];
    if(order.indexOf(level)<=order.indexOf(this.snapshot.level))throw Error("作用域层级无效");
    return new Scope(level,key,this);
  }
  assertLive(){
    if(this.signal.aborted)throw Error("作用域已关闭");
  }
  defer(clean:Dispose){
    if(this.signal.aborted){clean();return ()=>{};}
    const off=()=>{
      if(this.#cleanups.delete(off))clean();
    };
    this.#cleanups.add(off);
    return off;
  }
  provide<T>(key:Token<T>,value:T){
    this.assertLive();
    if(this.#services.has(key.id))throw Error("重复提供服务 "+key.name);
    this.#services.set(key.id,value);
    return this.defer(()=>this.#services.delete(key.id));
  }
  find<T>(key:Token<T>):T|undefined{
    this.assertLive();
    if(this.#services.has(key.id))return this.#services.get(key.id) as T;
    return this.#parent?.find(key);
  }
  use<T>(key:Token<T>):T{
    const value=this.find(key);
    if(value===undefined)throw Error("缺少服务 "+key.name);
    return value;
  }
  close(){
    if(this.signal.aborted)return;
    this.#controller.abort();
    for(const off of [...this.#cleanups].reverse()){
      try{off();}catch{console.error("作用域资源释放失败");}
    }
  }
}
