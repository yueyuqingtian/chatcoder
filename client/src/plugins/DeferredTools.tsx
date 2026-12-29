/** 首次打开会话再取整组工具。注册器与等待中的 Promise 都不持有会话 id 或组件参数。 */
import { useSyncExternalStore } from "react";
import { h } from "vue";
import { NButton } from "naive-ui";
import { WorkbenchTheme } from "../../../frontend/src/theme";
import { createDeferredClient } from "../../../frontend/src/core/deferredClient";
import { NaiveHost } from "../components/ui/NaiveHost";
import { useUiStore } from "../store/ui";
import type { SessionToolCardProps } from "../components/chat/toolcard/SessionToolCard";

type ToolView=typeof import("../components/chat/toolcard/SessionToolCard").SessionToolCard;
let attempts=0;
const client=createDeferredClient<ToolView>(async()=>{
  // 显式重试不再导入 Chromium 已缓存失败的门面。备用入口也是编译期固定的本地组件。
  if (++attempts===1) return (await import("./sessionToolViews")).toolView();
  return (await import("../components/chat/toolcard/SessionToolCard")).SessionToolCard;
});

function Failed() {
  const en=useUiStore(s=>s.language==="en");
  const canRetry=attempts===1;
  const label=canRetry ? (en?"Retry tools":"重试会话工具") : (en?"Tools unavailable":"会话工具暂不可用");
  const action=()=>h(NButton,{
    size:"small", secondary:true, disabled:!canRetry, "data-tools-load":canRetry?"retry":"failed",
    onClick:()=>{if (canRetry) client.retry();},
  }, {default:()=>label});
  return <NaiveHost role="alert" style={{position:"absolute",top:10,right:18,zIndex:3}}
    node={h(WorkbenchTheme,null,{default:action})}/>;
}

export function SessionToolCard(props: SessionToolCardProps) {
  const state=useSyncExternalStore(client.subscribe,client.read,client.read);
  if (state.phase!=="ready") return state.phase==="failed"?<Failed/>:null;
  const Active=state.views;
  return <Active {...props}/>;
}
