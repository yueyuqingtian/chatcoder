// plan-20261217-kernel：按窗口、按一次选取发放一个地址。原生 File 不暴露给资源消费者。
export const reportAddress="dsh-resource://chatcoder-manifest/current";
export const reportProtocol="chatcoder-manifest";
type Dispose=()=>void;
type Failure=Readonly<{message:string}>;
type Frame<T>={ok:true;value:T}|{ok:false;error:Failure};
export type ResourceSnapshot<T>=Readonly<{
  status:"none"|"loading"|"live"|"failed";
  value:T|undefined;
  failure:Failure|undefined;
}>;
interface Provider<T>{
  readonly protocol:string;
  open(address:string,ctx:{readonly signal:AbortSignal}):AsyncIterable<Frame<T>>;
}

export function reportResources<T>(lease:AbortSignal){
  let provider:Provider<T>|undefined,reader:AbortController|undefined;
  const none:ResourceSnapshot<T>=Object.freeze({status:"none",value:undefined,failure:undefined});
  const loading:ResourceSnapshot<T>=Object.freeze({status:"loading",value:undefined,failure:undefined});
  let snapshot=none;
  const unavailable=Object.freeze({getSnapshot:()=>none,subscribe:()=>()=>{}});
  const listeners=new Set<Dispose>();
  const pins=new Map<AbortSignal,Dispose>();
  function update(value:ResourceSnapshot<T>){
    if(value===snapshot)return;
    snapshot=Object.freeze(value);
    for(const notify of [...listeners]){
      if(snapshot!==value)break;
      if(listeners.has(notify))try{notify();}catch{/* 一个面板的刷新错误不终止其他订阅。 */}
    }
  }
  function stop(){
    const previous=reader;
    reader=undefined;
    previous?.abort();
  }
  async function consume(current:Provider<T>,controller:AbortController){
    const {signal}=controller;
    try{
      for await(const frame of current.open(reportAddress,{signal})){
        if(signal.aborted||reader!==controller)break;
        update(frame.ok?{status:"live",value:frame.value,failure:undefined}:
          {status:"failed",value:snapshot.value,failure:frame.error});
        if(signal.aborted)break;
      }
    }catch{
      if(!signal.aborted&&reader===controller)
        update({status:"failed",value:snapshot.value,failure:{message:"读取中断，请重新选择清单。"}});
    }
  }
  function refresh(){
    if(lease.aborted||!provider){stop();update(none);return;}
    if(!listeners.size&&!pins.size){stop();update(loading);return;}
    if(reader)return;
    const controller=reader=new AbortController();
    update(loading);
    if(!controller.signal.aborted)void consume(provider,controller);
  }
  const source=Object.freeze({
    getSnapshot:()=>snapshot,
    subscribe(listener:Dispose){
      if(lease.aborted)return ()=>{};
      const notify=()=>listener();
      listeners.add(notify);
      refresh();
      return ()=>{if(listeners.delete(notify))refresh();};
    },
  });
  function register(item:Provider<T>){
    if(lease.aborted||item.protocol!==reportProtocol)throw Error("未授权的清单资源");
    if(provider)throw Error("该资源已有提供者");
    // 每次注册创建不同令牌，同一个对象重新注册后，过期的释放函数不能撤掉它。
    const current=provider=Object.freeze({protocol:item.protocol,open:item.open.bind(item)});
    refresh();
    return ()=>{if(provider===current){provider=undefined;refresh();}};
  }
  function pin(address:string,signal:AbortSignal){
    if(address!==reportAddress||lease.aborted||signal.aborted||pins.has(signal))return;
    const off=()=>{if(pins.delete(signal))refresh();};
    pins.set(signal,off);
    signal.addEventListener("abort",off,{once:true});
    refresh();
  }
  if(!lease.aborted)lease.addEventListener("abort",()=>{
    provider=undefined;
    for(const [signal,off] of pins)signal.removeEventListener("abort",off);
    pins.clear();
    refresh();
    listeners.clear();
  },{once:true});
  return Object.freeze({register,pin,source:(address:string)=>address===reportAddress?source:unavailable});
}
