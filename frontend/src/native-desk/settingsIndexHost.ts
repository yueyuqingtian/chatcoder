// 此设置插件独立按需加载；宿主适配器只转接能力，界面由对应的 Vue 单文件组件负责。
import { h } from "vue";
import { api } from "../../../client/src/api/client";
import { IndexLibrary } from "../plugins/indexLibrary";
import type { IndexHost } from "../core/indexLibrary";
import { deskPage } from "./contract";

const indexHost:IndexHost={
  read:api.symbolIndexWorkspaces,search:api.symbolIndexSearch,enable:api.symbolIndexEnable,
  disable:api.symbolIndexDisable,rebuild:api.symbolIndexRebuild,
  events(submit){
    const listener=(event:Event)=>submit((event as CustomEvent<unknown>).detail);
    window.addEventListener("chatcoder:symbol-index-progress",listener);
    return ()=>window.removeEventListener("chatcoder:symbol-index-progress",listener);
  },
};
export const NativeIndex=deskPage("NativeIndex",s=>()=>h(IndexLibrary,{host:indexHost,
  path:s.projects.find(p=>p.id===s.projectId)?.path}));
