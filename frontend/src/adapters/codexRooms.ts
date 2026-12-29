import {collaborationHttp as http} from "../../../client/src/api/client";
import type {Choice,ResumePreview,Room,Round,Source} from "../../../client/src/components/collaboration/model";
import type {Account} from "./collabAccounts";

export type BoundSource=Source&{account_id?:number};
export type BoundChoice=Choice&{account_id?:number};
export function codexAccount(members:BoundChoice[]){
  const id=members.find(m=>m.agent==="codex")?.account_id;
  return typeof id==="number"&&Number.isSafeInteger(id)&&id>0?id:undefined;
}
export type Strategy="new_session_summary"|"resume_original";
type Receipt={room:Room;account:Account;round:Round;strategy:Strategy};
const base="/collaboration/rooms/";
export function preview(room:number,round:number){
  return http.get<ResumePreview>(base+room+"/resume-preview?agent=codex&round_id="+round);
}
export async function switchAndResume(room:number,round:number,account:number,strategy:Strategy,text:string){
  const result=await http.post<Receipt>(base+room+"/switch-resume",{
    agent:"codex",account_id:account,round_id:round,strategy,prompt_override:text,
  });
  if(result.room?.id!==room||result.account?.id!==account||!result.account.is_active||!result.account.desktop_managed||
    codexAccount(result.room.members)!==account||result.strategy!==strategy||!(result.round?.id>round)||
    result.round.prompt!==text||result.round.jobs?.length!==1||result.round.jobs[0].agent!=="codex")throw Error();
  return result;
}
