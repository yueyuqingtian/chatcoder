/** 旧壳只保留 React 订阅与原消息回执。 */
import {useStore,type UseBoundStore} from "zustand";
import {createWorkflowState,type WorkflowState} from "./workflow.vanilla";
export * from "./workflow.vanilla";

const store=createWorkflowState(async (sid,text,unchanged)=>{
  const {useChatStore}=await import("./chat");
  const chat=useChatStore.getState();
  if(chat.currentSessionId!==sid||!unchanged())
    throw new Error("工作流状态已变化，请先返回列表核对。");
  let queued=false;
  const id=await chat.sendTurn(text,undefined,undefined,undefined,undefined,undefined,"queue",()=>{queued=true;});
  return id!=null||queued;
});
function useBound<T>(select?:(state:WorkflowState)=>T){
  return useStore(store,select??(v=>v as unknown as T));
}
export const useWorkflowStore=Object.assign(useBound,store) as UseBoundStore<typeof store>;
