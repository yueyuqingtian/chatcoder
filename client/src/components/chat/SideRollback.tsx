import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ApiError } from "../../api/client";
import { useChatStore } from "../../store/chat";
import { useSideChatStore } from "../../store/sideChat";
import { ownsTurn, previewLease, readPreview, runRollback } from "../../store/rollbackExchange";
import { RollbackDialog } from "./RollbackConfirmModal";

type Preview=(tid:number)=>Promise<boolean>;
type Request={pending:Awaited<ReturnType<typeof readPreview>>;current:()=>boolean};
const Scope=createContext<Preview|null>(null);
export function useRollbackPreview(){
  const side=useContext(Scope);
  const main=useChatStore(s=>s.requestRollbackPreview);
  return side??main;
}

/** 面板隐藏、切换或销毁即撤销预览。即使又回到同一侧会话，旧回执也不能弹出确认。 */
export function SideRollback({sessionId,visible,children}:{sessionId:number;visible:boolean;children:ReactNode}){
  const live=useRef(0);
  const [request,setRequest]=useState<Request|null>(null);
  useLayoutEffect(()=>{
    ++live.current;
    if(!visible)setRequest(null);
    return ()=>{++live.current;};
  },[sessionId,visible]);
  const side=()=>useSideChatStore.getState().convos[sessionId];
  const preview=useCallback<Preview>(async tid=>{
    if(!visible||!ownsTurn(side(),sessionId,tid))return false;
    const id=live.current;
    const valid=previewLease();
    if(!valid)return false;
    const current=()=>valid()&&id===live.current&&ownsTurn(side(),sessionId,tid);
    try{
      const pending=await readPreview(tid);
      if(!current())return false;
      setRequest({pending,current});
      return true;
    }catch(e){
      if(current())useChatStore.setState({error:String(e).includes("无快照")?"侧边会话本轮暂无可回滚的快照。":String(e)});
      return false;
    }
  },[sessionId,visible]);
  return <Scope.Provider value={preview}>
    {children}
    {visible&&request&&<RollbackDialog label="侧边会话 · 回滚确认" pending={request.pending}
      cancelRollback={()=>setRequest(null)}
      confirmRollback={async opts=>{
        setRequest(null);
        if(!request.current())return;
        const id=live.current;
        const tid=request.pending.turnId;
        try{
          await runRollback(sessionId,tid,opts?.restoreToComposer??true,opts?.allowPartial??false);
        }catch(e){
          if(id!==live.current)return;
          if(e instanceof ApiError&&e.status===409){
            await preview(tid); // 只重读，仍需用户确认
          }else useChatStore.setState({error:String(e)});
          return;
        }
        await useSideChatStore.getState().refreshSide(sessionId);
      }}
    />}
  </Scope.Provider>;
}
