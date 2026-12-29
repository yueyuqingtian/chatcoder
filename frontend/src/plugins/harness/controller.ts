import { shallowRef } from "vue";
import { commandScope } from "./actions";
import { manifestToolbar } from "./toolbar";

export function startInspector(signal:AbortSignal){
  const toolbar=manifestToolbar(signal);
  const pending=shallowRef(false);
  const local=Object.freeze({
    name:"harness",
    label:()=>"检查 Harness 清单",
    description:()=>"仅本窗口",
    // 本机清单检查不依赖活动任务。未打开任务时使用空投影，不伪造会话 ID。
    available:()=>!signal.aborted,
    ui:Object.freeze({kind:"action" as const,run:()=>{pending.value=true;}}),
  });
  const commands=commandScope(signal,local,[]);
  let release:(()=>void)|undefined;
  function revoke(){
    release?.();
    release=undefined;
    pending.value=false;
  }
  signal.addEventListener("abort",revoke,{once:true});
  return Object.freeze({
    signal,toolbar,
    get enabled(){return commands.enabled;},
    get requested(){return commands.enabled&&pending.value;},
    dismiss(){pending.value=false;},
    setShortcut(value:boolean){
      if(signal.aborted)return false;
      if(!value)revoke();
      else if(!commands.enabled)release=commands.register(local);
      return true;
    },
    candidate:commands.candidate,
  });
}
