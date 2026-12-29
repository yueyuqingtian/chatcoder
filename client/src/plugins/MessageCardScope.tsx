import { useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ConvoScopeContext, useScoped } from "../components/chat/convoScope";
import { useChatStore } from "../store/chat";
import { useSideChatStore } from "../store/sideChat";
import { draftOwner, useDraftsStore } from "../store/drafts";
import { api } from "../api/client";

export function useCardOwner(){
  const id=useScoped("currentSessionId");
  const side=useContext(ConvoScopeContext);
  const created=useDraftsStore(s=>id==null?undefined:s.getDraft(String(id))?.sessionStamp);
  const key=[side==null?"main":"side",id,created].join(":");
  return {id,side,key};
}

// 计划卡只在本轮规划时订阅自己的流，历史卡不扫描活动流，也不消费另一侧正文。
export function usePlanLength(side:number|null,active:boolean){
  return useSyncExternalStore(side==null?useChatStore.subscribe:useSideChatStore.subscribe,()=>{
    if(!active)return 0;
    const streams=side==null?useChatStore.getState().streamingBuffers:
      useSideChatStore.getState().convos[side]?.streamingBuffers;
    let sum=0;
    if(streams)for(const id in streams)sum+=streams[id].length;
    return sum;
  });
}

function pending(side:number,turnId:number){
  const conversation=useSideChatStore.getState().convos[side];
  const turn=conversation?.turns.find(t=>t.id===turnId);
  return !!turn&&turn.session_id===side&&!turn.inherited&&turn.status==="awaiting_confirmation";
}
const pendingDecisions=new Map<string,()=>boolean>();

/** 只接受当前侧聊的显式选择；不调用主区确认器，不修改主区的运行、权限和队列。 */
export function useSideDecision(side:number|null,turnId?:number|null){
  const [busy,setBusy]=useState(false);
  const [done,setDone]=useState(false);
  const [notice,setNotice]=useState("");
  const mounted=useRef(false);
  useEffect(()=>{mounted.current=true;return ()=>{mounted.current=false;};},[]);
  const available=useSideChatStore(s=>{
    if(side==null||turnId==null)return false;
    const row=s.convos[side]?.turns.find(t=>t.id===turnId);
    return !!row&&row.session_id===side&&!row.inherited&&row.status==="awaiting_confirmation";
  });
  async function decide(accepted:boolean){
    if(side==null||turnId==null||!available||done||busy||!pending(side,turnId))return;
    const key=side+":"+turnId;
    if(pendingDecisions.get(key)?.()){
      setNotice("此计划正在处理中，请稍后查看。");
      return;
    }
    const owns=draftOwner(String(side));
    pendingDecisions.set(key,owns);
    setNotice("");
    setBusy(true);
    try{
      const result=await api.confirmPlanTurn(turnId,{accepted});
      if(!owns())return;
      if(result?.ok!==true||result.mode!==(accepted?"confirmed":"cancelled"))throw new Error();
      if(mounted.current)setDone(true);
      // 切换到另一侧聊后只允许刷新原有仓库；缺失的桶、复用 ID 的新会话一律不动。
      const store=useSideChatStore.getState();
      if(accepted&&result.permission_mode==="agent"&&owns())store.confirmSideMode(side,turnId);
      if(store.convos[side])await store.refreshSide(side);
      if(mounted.current&&owns()&&pending(side,turnId))setNotice("已提交，等待此会话更新。");
    }catch{
      if(mounted.current&&owns())setNotice("计划状态未更新，请重新打开此侧聊核对。");
    }finally{
      if(pendingDecisions.get(key)===owns)pendingDecisions.delete(key);
      if(mounted.current&&owns())setBusy(false);
    }
  }
  return {available,busy:busy||done,notice,decide};
}
