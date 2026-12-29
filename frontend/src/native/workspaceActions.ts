import {onBeforeUnmount,watch} from "vue";
import {openCreateProject} from "../features/project/projectDialogStore";
import type {NativeScope} from "./scope";

export function useWorkspaceActions(s:NativeScope,toggle:()=>void,canToggle:()=>boolean){
  let generation=0,alive=true;
  watch([()=>s.projectId,()=>s.sessionId,()=>s.route,()=>s.settingsTab,()=>s.commands],()=>{generation++;},{flush:"sync"});
  onBeforeUnmount(()=>{alive=false;generation++;});
  function notify(zh:string,en:string){s.notify(s.language==="en"?en:zh);}
  function workspace(){
    if(!alive)return;
    openCreateProject();
  }
  function terminal(fresh:boolean){
    if(s.route!=="chat"||s.sessionId===null||s.projectId===null){
      notify("请先打开项目中的任务。","Open a task in a project first.");return;
    }
    s.freshTerminal=fresh?{sessionId:s.sessionId,projectId:s.projectId}:undefined;
    s.openPanel("terminal");
  }
  return {workspace,terminal,sidebar:()=>{if(canToggle())toggle();}};
}
export type WorkspaceActions=ReturnType<typeof useWorkspaceActions>;
