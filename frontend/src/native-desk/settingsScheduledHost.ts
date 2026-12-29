// 此设置插件独立按需加载；宿主适配器只转接能力，界面由对应的 Vue 单文件组件负责。
import { h, ref } from "vue";
import { api } from "../../../client/src/api/client";
import { get } from "../../../client/src/api/client.transport";
import { Schedule } from "../plugins/schedule";
import type { ScheduleHost } from "../core/schedule";
import { deskPage } from "./contract";

const book:ScheduleHost={
  list:()=>get<unknown>("/scheduled-tasks?include_dispatch=1"),
  preview:(id,count,signal)=>get<unknown>(`/scheduled-tasks/${id}/preview?count=${count}&include_missed=1&include_reconciliation=1`,signal),
  run:api.runScheduledTask,remove:api.deleteScheduledTask,
  update:api.updateScheduledTask,create:api.createScheduledTask,validate:api.validateCron,
};
const preference="chatcoder.keepAwake";
const keepAwake=ref(false);
try { keepAwake.value=localStorage.getItem(preference)==="1"; } catch { /* 当前窗口生效 */ }
export function nativeSchedule(gallery=false){
  return deskPage(gallery?"NativeAutomation":"NativeSchedule",s=>()=>h(Schedule,{
    host:book,sessions:s.sessions.map(({id,title,project_id})=>({id,title,project_id})),currentId:s.sessionId,projectId:s.projectId,gallery,
    keepAwake:keepAwake.value,setAwake:(on:boolean)=>{
      keepAwake.value=on;
      try{localStorage.setItem(preference,on?"1":"0");}catch{s.notify("仅在当前窗口生效。");}
    },
  }));
}
export function wantsWake(){return keepAwake.value;}
