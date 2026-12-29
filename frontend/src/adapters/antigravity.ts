import {api} from "../../../client/src/api/client";
import {post,baseForFetch} from "../../../client/src/api/client.transport";
import {getAccountsAuthPort} from "../ports/hostPort";

export type Session={status:string;login_id?:string;expires_in?:number;account?:string;project?:string;tier?:string;expires?:number};
export type ImportData={access_token:string;expires_at:string};
export async function readLogin(file:File):Promise<ImportData>{
  if(!file.size||file.size>65536)throw Error();
  const data=JSON.parse(await file.text());
  const token=data?.access_token,expires=data?.expires_at;
  if(typeof token!=="string"||!/^[!-~]{12,16384}$/.test(token)||typeof expires!=="string"||
    !/(?:Z|[+-]\d\d:\d\d)$/.test(expires))throw Error();
  const ms=Date.parse(expires)-Date.now();
  if(!Number.isFinite(ms)||ms<6000||ms>86400000)throw Error();
  return {access_token:token,expires_at:expires};
}
const path=(id:number)=>"/providers/"+id+"/antigravity/";
export const antigravity={
  start:(id:number)=>post<Session>(path(id)+"login/start",{}),
  cancel:(id:number,nonce:string)=>post<{ok:boolean;status:string}>(path(id)+"login/cancel?login_id="+encodeURIComponent(nonce),{}),
  async status(id:number,nonce:string,signal:AbortSignal):Promise<Session>{
    const result=await fetch((await baseForFetch())+path(id)+"login/status"+(nonce?"?login_id="+encodeURIComponent(nonce):""),
      {cache:"no-store",redirect:"error",signal});
    if(!result.ok)throw Error();
    return result.json();
  },
  async open(id:number,nonce:string){
    return getAccountsAuthPort().openAntigravityLogin(id,nonce);
  },
  import:(id:number,data:ImportData)=>post<Session>(path(id)+"login/import",data),
  sync:api.antigravitySync,logout:api.antigravityLogout,
  quota:(id:number)=>api.antigravityQuota(id,true),
};
