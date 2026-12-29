/** 首页不会持有目录选择、缩略聊天与完整 Markdown 阅读器。视图只在用户打开时取一次。 */
import { useLayoutEffect, useMemo, useSyncExternalStore, type RefObject } from "react";
import { createDeferredClient } from "../../../frontend/src/core/deferredClient";
import { Button, Dialog } from "../components/ui";
import { useUiStore } from "../store/ui";
import { useProjectDialogStore } from "../store/projectDialog";
import "./deferredWorkspace.css";

const idle = () => () => {};
let projectTries=0,chatTries=0;
const projectView = createDeferredClient(() => ++projectTries===1
  ? import("./projectIntent").then(m => m.project())
  : import("../components/project/ProjectDialog").then(m => m.ProjectDialog));
const chatView = createDeferredClient(() => ++chatTries===1
  ? import("./miniIntent").then(m => m.mini())
  : import("../components/panel/MiniChat").then(m => m.MiniChat));

// 启动前捕获真实入口；模块抵达只替换内容，不算关闭。弱引用不延长已离开页面的生命期。
function useOpener(){
  const origin=useMemo(()=>{
    let opener:WeakRef<HTMLElement>|undefined;
    return {
      capture(){
        const el=document.activeElement;
        opener=el instanceof HTMLElement&&el!==document.body ? new WeakRef(el) : undefined;
      },
      get current(){
        return useProjectDialogStore.getState().open ? null : opener?.deref() ?? null;
      },
    };
  },[]);
  useLayoutEffect(()=>useProjectDialogStore.subscribe((current,last)=>{
    if(current.open&&!last.open)origin.capture();
  }),[origin]);
  return origin;
}

// 开关只订阅小型布尔量。关闭会撤销等待器；已载入后保留原始单例以完成退场动画。
export function ProjectDialog() {
  const origin=useOpener();
  const open=useProjectDialogStore(s=>s.open);
  const state=useSyncExternalStore(open ? projectView.subscribe : idle,projectView.read,projectView.read);
  if(state.phase==="ready"){
    const View=state.views;
    return <View returnFocusRef={origin}/>;
  }
  if(!open)return null;
  return <ProjectWaiting failed={state.phase==="failed"} origin={origin}/>;
}

function ProjectWaiting({failed,origin}:{failed:boolean;origin:RefObject<HTMLElement|null>}){
  const en=useUiStore(s=>s.language==="en");
  const edit=useProjectDialogStore(s=>s.mode==="edit");
  const close=useProjectDialogStore(s=>s.hide);
  const title=edit ? (en?"Edit project":"编辑项目") : (en?"New project":"新建项目");
  return <Dialog open returnFocusRef={origin} title={title} onClose={close} size="compact" footer={<>
    <Button variant="secondary" onClick={close}>{en?"Cancel":"取消"}</Button>
    {failed && projectTries===1 && <Button onClick={projectView.retry} data-project-retry="">{en?"Retry":"重试"}</Button>}
  </>}>
    <div role={failed?"alert":"status"} data-project-wait="" aria-busy={!failed}>
      {failed ? (en?"Could not open this dialog. No project was changed.":"项目窗口未能打开，未修改项目。")
              : (en?"Opening…":"正在打开…")}
    </div>
  </Dialog>;
}

// 外层只在工具面板进入全屏时挂载，离开即卸载；此模块不保存会话号或草稿。
export function MiniChat({native=false}:{native?:boolean}){
  const state=useSyncExternalStore(chatView.subscribe,chatView.read,chatView.read);
  if(state.phase==="ready"){
    const View=state.views;
    return <View native={native}/>;
  }
  return <MiniWaiting failed={state.phase==="failed"}/>;
}

function MiniWaiting({failed}:{failed:boolean}){
  const en=useUiStore(s=>s.language==="en");
  return <div className="wb-mini-wait" role={failed?"alert":"status"} aria-busy={!failed}>
    {failed ? (en?"Could not load chat":"小窗未能打开") : (en?"Opening chat…":"正在打开小窗…")}
    {failed && chatTries===1 && <Button size="sm" onClick={chatView.retry}>{en?"Retry":"重试"}</Button>}
  </div>;
}
