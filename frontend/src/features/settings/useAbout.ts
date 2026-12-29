import {computed,onBeforeUnmount,onMounted,ref,shallowRef} from "vue";
import {summary,type AboutHost,type Channel} from "../../core/about";
import {readableError} from "../../core/errorMessage";

export function useAbout(host:AboutHost){
  const model=shallowRef(host.read()),now=ref(Date.now()),warning=ref("");
  const status=computed(()=>model.value.status),channels=computed(()=>model.value.channels);
  const pending=ref(new Set<string>());
  let unsubscribe:(()=>void)|undefined,timer:number|undefined,alive=true;
  function clock(){
    window.clearTimeout(timer);
    if(!alive||document.hidden)return;
    now.value=Date.now();
    const stamp=channels.value?.report?.testedAt;
    if(stamp)timer=window.setTimeout(clock,now.value-stamp<60000?1000:30000);
  }
  function sync(){
    if(!alive)return;
    const old=channels.value?.report?.testedAt;
    model.value=host.read();
    if(old!==channels.value?.report?.testedAt)clock();
  }
  async function run(id:string,action:()=>Promise<void>){
    if(!alive||pending.value.has(id))return;
    if(id==="channel"&&channels.value?.measuring)return;
    pending.value.add(id);warning.value="";
    const previous=channels.value?.report?.testedAt;
    try{
      await action();
      if(!alive)return;
      sync();
      if(action===host.measure && previous===channels.value?.report?.testedAt && !channels.value?.measuring)
        warning.value="没有收到新的测速结果，请检查网络后重试。";
    }
    catch(err){if(alive)warning.value=readableError(err,"操作未确认，请检查应用状态后再试。");}
    finally{if(alive)pending.value.delete(id);}
  }
  onMounted(()=>{
    unsubscribe=host.subscribe(sync);sync();clock();
    document.addEventListener("visibilitychange",clock);
    if(status.value.state!=="unsupported")void run("initial",()=>host.history());
  });
  onBeforeUnmount(()=>{
    // plan-20261217-dot-b2v：后台下载属于应用；离开页面仅注销展示任务，不中止用户已启动的下载。
    alive=false;unsubscribe?.();window.clearTimeout(timer);document.removeEventListener("visibilitychange",clock);
  });
  const headline=computed(()=>{
    const {appVersion,releaseSource}=model.value;
    const source=releaseSource==="mirror"?"镜像源":releaseSource==="local"?"本地日志":"GitHub Releases";
    return summary(status.value,appVersion,source);
  });
  const active=computed(()=>{
    const s=status.value;
    return s.state==="available"||s.state==="downloading"||s.state==="downloaded"?s:null;
  });
  function copyError(){
    const s=status.value;
    if(s.state==="error")void run("copy",()=>navigator.clipboard.writeText(s.message));
  }
  function select(id:Channel|"auto"){
    if(channels.value&&id!==channels.value.mode)void run("channel",()=>host.channel(id));
  }
  return {model,status,channels,headline,active,pending,run,select,copyError,now,warning};
}
