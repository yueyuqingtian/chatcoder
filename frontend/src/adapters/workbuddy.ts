import {api} from "../../../client/src/api/client";
import {ApiError,post,baseForFetch,toApiError} from "../../../client/src/api/client.transport";
import {getAccountsAuthPort} from "../ports/hostPort";

export type Account={credential_id:number;label:string;state?:"ok"|"cooldown"|"disabled"|"unlinked"|"locked"|"needs_reauth"|"unavailable"};
export type Login={
  provider?:string;
  provider_id?:number;
  status:string;
  login_id?:string;
  expires_in?:number;
  auth_url?:string;
  credential_id?:number;
  account_label?:string;
  completion?:string;
  accounts?:Account[];
};
export type StatusMode="poll"|"inspect"|"reconcile";
export {ApiError};

const path=(id:number)=>"/providers/"+id+"/workbuddy/login/";
export function checkId(id:unknown):id is string{return typeof id==="string"&&/^[a-f0-9]{32}$/.test(id);}
function statusQuery(nonce:string,mode:StatusMode){
  if(mode==="reconcile"){
    if(!checkId(nonce))throw new Error("核对授权结果需要有效的登录编号");
    return "?login_id="+encodeURIComponent(nonce)+"&reconcile=1";
  }
  if(mode==="inspect"){
    if(!checkId(nonce))throw new Error("查看授权地址需要有效的登录编号");
    return "?login_id="+encodeURIComponent(nonce)+"&inspect=1";
  }
  return nonce?"?login_id="+encodeURIComponent(nonce):"";
}
export const workbuddy={
  start:(id:number)=>post<Login>(path(id)+"start",{}),
  cancel:(id:number,nonce:string)=>post<{ok:boolean;status:string}>(path(id)+"cancel?login_id="+encodeURIComponent(nonce),{}),
  async status(id:number,nonce:string,signal:AbortSignal,mode:StatusMode="poll"):Promise<Login>{
    // plan-20261217-kernel：取回已批准的令牌后可能提交本地账号，连接中断时不自动重试；保留 HTTP 状态码供上层分态核对。
    const result=await fetch((await baseForFetch())+path(id)+"status"+statusQuery(nonce,mode),
      {cache:"no-store",redirect:"error",signal});
    if(!result.ok){
      const raw=await result.text().catch(()=>"");
      throw toApiError(result,raw);
    }
    return result.json();
  },
  reconcile:(id:number,nonce:string,signal:AbortSignal)=>workbuddy.status(id,nonce,signal,"reconcile"),
  inspect:(id:number,nonce:string,signal:AbortSignal)=>workbuddy.status(id,nonce,signal,"inspect"),
  async open(id:number,nonce:string){
    return checkId(nonce)&&await getAccountsAuthPort().openWorkbuddyLogin(id,nonce);
  },
  sync:api.workbuddySync,logout:api.workbuddyLogout,
  credits:api.workbuddyCredits,claim:api.workbuddyCheckin,
};
