import {api,type Ta3QuotaOut,type Ta3QuotaActionResult} from "../../../client/src/api/client";
import {post,baseForFetch,toApiError} from "../../../client/src/api/client.transport";
import {getAccountsAuthPort} from "../ports/hostPort";

export type Session={status:string;login_id?:string;expires_in?:number;account?:{label:string;orgId:string}};
export type Quota=Ta3QuotaOut&{grant?:string};
const path=(id:number)=>"/providers/"+id+"/ta3/";
export const ta3={
  start:(id:number)=>post<Session>(path(id)+"login/start",{}),
  cancel:(id:number,nonce:string)=>post<{ok:boolean;status:string}>(path(id)+"login/cancel?login_id="+encodeURIComponent(nonce),{}),
  async status(id:number,nonce:string,signal:AbortSignal):Promise<Session>{
    const result=await fetch((await baseForFetch())+path(id)+"login/status"+(nonce?"?login_id="+encodeURIComponent(nonce):"?stored=1"),
      {cache:"no-store",redirect:"error",signal:AbortSignal.any([signal,AbortSignal.timeout(18000)])});
    if(!result.ok)throw toApiError(result,await result.text());
    return result.json();
  },
  async open(id:number,nonce:string|null){
    return getAccountsAuthPort().openTa3Page(id,nonce);
  },
  sync:api.ta3Sync,logout:api.ta3Logout,
  quota:(id:number):Promise<Quota>=>api.ta3Quota(id,{force:true}),
  trend:api.ta3QuotaTrend,models:api.ta3ModelStatus,
  change(id:number,window:string,remark:string,grant:string){
    if(!["DAILY","WEEKLY","MONTHLY"].includes(window))throw Error();
    return window==="DAILY"?post<Ta3QuotaActionResult>(path(id)+"quota/overdraft",{remark,grant}):
      post<Ta3QuotaActionResult>(path(id)+"quota/reset",{window_type:window,remark,grant});
  },
};
