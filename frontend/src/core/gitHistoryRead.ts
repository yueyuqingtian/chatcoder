/** The inspector uses the same query contract as the older Git panel; no authority is added here. */
import type { api } from "../../../client/src/api/client";
import type { GitScope } from "../../../client/src/api/client.timelineTypes";

export const HISTORY_PAGE=40;
type HistoryApi=Pick<typeof api,"gitLog"|"gitCommitDetail"|"gitCommitDiff">;
export function gitHistoryReads(wire:HistoryApi,project:number) {
  return {
    page:(skip:number,scope:GitScope)=>wire.gitLog(project,HISTORY_PAGE,skip,scope),
    commit:(sha:string,scope:GitScope)=>wire.gitCommitDetail(project,sha,scope),
    diff:(sha:string,path:string,scope:GitScope)=>wire.gitCommitDiff(project,sha,path,scope),
  };
}
type RepoRow = {rel:string;is_root:boolean};
export function chooseGitRepository<T extends RepoRow>(
  rows:readonly T[],current:string|undefined,sessionSaved:string|null,projectSaved:string|null,
): T|undefined {
  for(const candidate of [current,sessionSaved,projectSaved]){
    if(candidate==null)continue;
    const found=rows.find(row=>row.rel===candidate);
    if(found)return found;
  }
  return rows.find(row=>row.rel==="")||rows.find(row=>row.is_root===true)||rows[0];
}
type ReadOwner={projectId:number;sessionId:number|null;repo:string};
/** A follow-up to an existing write must use the original selected target, not the live form. */
export function gitRepoLease(owner:()=> (ReadOwner&{epoch:number})|null) {
  const at=owner();
  if(!at)return;
  const scope:GitScope={sessionId:at.sessionId,repo:at.repo,freshness:"refresh"};
  return {scope,valid:()=>{
    const now=owner();
    return now?.projectId===at.projectId&&now.sessionId===at.sessionId&&now.repo===at.repo&&now.epoch===at.epoch;
  }};
}
export function gitReadLane(owner:()=>ReadOwner|null) {
  const active=new Map<string,AbortController>();
  function stop(key:string){
    const old=active.get(key);
    active.delete(key);
    old?.abort();
  }
  function clear(){
    for(const key of active.keys())stop(key);
  }
  function begin(key:string){
    const at=owner();
    if(!at)return;
    stop(key);
    const token=new AbortController();
    active.set(key,token);
    const scope:GitScope={sessionId:at.sessionId,repo:at.repo,signal:token.signal,freshness:"refresh"};
    return {scope, valid:()=>{
      const now=owner();
      return active.get(key)===token&&!token.signal.aborted&&now?.projectId===at.projectId
        &&now.sessionId===at.sessionId&&now.repo===at.repo;
    },finish:()=>{
      if(active.get(key)!==token)return false;
      active.delete(key);
      return true;
    }};
  }
  return {begin,clear,stop};
}
