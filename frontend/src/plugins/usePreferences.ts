import { onUnmounted,onMounted,ref,shallowRef } from "vue";

export interface PreferencesHost<T extends object>{
  load(signal:AbortSignal):Promise<T>;
  writer:{
    settle():Promise<unknown>;
    send(delta:Partial<T>,retry?:boolean):Promise<string>;
    discardFailures():void;
  };
  failed():void;
}

/** 输入框 300ms 防抖；卸载补发，重入先等前次发送，再以服务端快照为准。
 * 单字段失败由 writer 单独保留。只显示通用错误，不把任意服务端信息带到弹层。 */
export function usePreferences<T extends object>(host:PreferencesHost<T>,ready?:(state:T)=>void){
  const cfg=shallowRef<T>(),loading=ref(true),saving=ref(false),saved=ref(false);
  const readFailed=ref(false),writeFailed=ref(false);
  const ctrl=new AbortController();
  const {signal}=ctrl;
  let timer:number|undefined,pending:Partial<T>={},version=0;
  async function load(){
    loading.value=true;readFailed.value=false;
    try{
      await host.writer.settle();
      if(signal.aborted)return;
      const snapshot=await host.load(signal);
      if(signal.aborted)return;
      host.writer.discardFailures();
      cfg.value=snapshot;
      ready?.(snapshot);
    }catch{if(!signal.aborted)readFailed.value=true;}
    finally{loading.value=false;}
  }
  async function flush(retry=false){
    window.clearTimeout(timer);
    const fields=pending;
    pending={};
    const id=++version;
    saving.value=true;
    let error=true;
    try{error=!!await host.writer.send(fields,retry);}
    catch{/* 不回显主进程或路径信息 */}
    if(version!==id)return false;
    if(signal.aborted){if(error)host.failed();return false;}
    if(retry||Object.keys(fields).length)saved.value=!error;
    writeFailed.value=error;
    saving.value=false;
    return !error;
  }
  function patch<K extends keyof T>(key:K,value:T[K],delay=false){
    if(signal.aborted||!cfg.value||loading.value)return;
    cfg.value={...cfg.value,[key]:value};
    pending[key]=value;
    ++version;
    saving.value=true;
    window.clearTimeout(timer);
    if(delay)timer=window.setTimeout(()=>void flush(),300);
    else void flush();
  }
  onMounted(()=>void load());
  // plan-co2d-1 子输入框卸载前会提交合法草稿，最后再关闭保存通道。
  onUnmounted(()=>{
    ctrl.abort();
    window.clearTimeout(timer);
    if(Object.keys(pending).length)void flush();
  });
  return {cfg,readFailed,writeFailed,loading,saving,saved,signal,load,flush,patch};
}
