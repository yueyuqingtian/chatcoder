import {get,patch,postMemoryScopeChange,PatchNotSent,PostNotSent} from "../../../../client/src/api/client.transport";
import {createManualMemoryLedger,ManualMemoryNotSent,type ManualMemoryPort} from "../../core/memoryManual";

export const memoryManualLedger=createManualMemoryLedger();

/** Settings manual action only. No list filter reuse, replay, or custom project on writes. */
export const memoryManualHost:ManualMemoryPort={
  list(pin,signal,current){
    const q=new URLSearchParams({include_candidate:"true"});
    if(pin.scope!==undefined)q.set("scope",pin.scope);
    if(pin.sessionId!==undefined)q.set("session_id",String(pin.sessionId));
    if(pin.projectId!==undefined)q.set("project_id",String(pin.projectId));
    if(pin.q!==undefined)q.set("q",pin.q);
    return get<unknown>("/memories?"+q,signal,{verifyCurrent:current});
  },
  session(id,signal,current){
    return get<unknown>("/sessions/"+id,signal,{verifyCurrent:current});
  },
  async write(plan,current){
    const path="/memories/"+plan.before.id, request=plan.request;
    try{
      return request.kind==="edit" ? await patch<unknown>(path,{text:request.text},current) :
        await postMemoryScopeChange(plan.before.id,request.scope,current);
    }catch(error){
      if(error instanceof PatchNotSent||error instanceof PostNotSent)throw new ManualMemoryNotSent();
      throw error;
    }
  },
};
