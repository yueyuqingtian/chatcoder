import {ref} from "vue";
import type {Actions,Supplier} from "./contract";

export interface ModelEditorProps {actions:Actions;supplier:Supplier;close:()=>void}
export function useSave(close:()=>void){
  const busy=ref(false),error=ref("");
  async function submit(apply:()=>Promise<boolean>){
    if(busy.value)return;
    busy.value=true;
    error.value="";
    try{
      if(await apply())close();
      else error.value="未核对到完整结果。请先刷新模型列表确认，再决定是否提交。";
    }catch(err){error.value=err instanceof Error&&err.message.trim()?`${err.message.trim()}（请先刷新模型列表确认，避免重复提交）`:"结果未确认。请先刷新模型列表，避免重复提交。";}
    finally{busy.value=false;}
  }
  return {busy,error,submit};
}
