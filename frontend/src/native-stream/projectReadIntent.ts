import {inject,provide,type InjectionKey} from "vue";
import type {MessageOut} from "@chatcoder/shared";
import {normalizeToolName} from "../../../client/src/components/chat/toolLabels";
import type {NativeScope} from "../native/scope";
import {workspaceFile} from "../native/global";
import type {NativeTranscriptModel} from "./types";

type Intent=(call:MessageOut|undefined,path:string|undefined)=>null|(()=>void);
const projectReadKey:InjectionKey<Intent>=Symbol("workbench.transcript.read-file-preview");
/** 仅真实参数中的当前工程只读文件可打开。路径文字和工具输出不能变成外部 URL 或可执行命令。 */
export function provideProjectReadIntent(getScope:()=>NativeScope|undefined,getModel:()=>NativeTranscriptModel){
  const resolve=(call:MessageOut|undefined,path:string|undefined)=>{
    const s=getScope(),m=getModel();
    if(!s||m.embedded||s.route!=="chat"||!s.projectId||!s.sessionId||m.sessionId!==s.sessionId||
      !call||call.thread_id!=null||call.session_id!==s.sessionId||call.msg_type!=="tool_call"||!path||
      !["read_file","fs_read"].includes(normalizeToolName(String(call.content?.tool??""))))return;
    const input=call.content?.args??call.content?.arguments;
    const arg=input&&typeof input==="object"?input as Record<string,unknown>:undefined;
    if(path!==(arg?.path??arg?.file_path))return;
    const project=s.projects.find(x=>x.id===s.projectId&&!x.archived);
    const owner=s.sessions.find(x=>x.id===s.sessionId);
    if(!project||!owner||owner.project_id!==project.id)return;
    const full=workspaceFile(project.path,path);
    return full?{s,m,project:project.id,session:owner.id,full}:undefined;
  };
  provide(projectReadKey,(call,path)=>{
    const captured=resolve(call,path);if(!captured)return null;
    return ()=>{
      const v=resolve(call,path);
      if(!v||!call||v.project!==captured.project||v.session!==captured.session||v.full!==captured.full||!v.m.messages.includes(call))return;
      // 沿用普通工作台既有文件预览：只由该文件按钮触发；行本身仍只展开/折叠。
      void v.m.onAction("open",{sessionId:v.session,href:v.full});
    };
  });
}
export const useProjectReadIntent=()=>inject(projectReadKey,null);
