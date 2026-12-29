import {api} from "../../../client/src/api/client";
import {post,baseForFetch} from "../../../client/src/api/client.transport";
import {getAccountsAuthPort} from "../ports/hostPort";
export type Session={status:string;login_id?:string;expires_in?:number;account?:{label:string;region:string}};
const path=(id:number)=>"/providers/"+id+"/trae/";
export const trae={
  start:(id:number)=>post<Session>(path(id)+"login/start",{}),
  cancel:(id:number,nonce:string)=>post<{ok:boolean;status:string}>(path(id)+"login/cancel?login_id="+encodeURIComponent(nonce),{}),
  async status(id:number,nonce:string,signal:AbortSignal):Promise<Session>{
    const result=await fetch((await baseForFetch())+path(id)+"login/status"+(nonce?"?login_id="+encodeURIComponent(nonce):""),
      {cache:"no-store",redirect:"error",signal});
    if(!result.ok)throw Error();
    return result.json();
  },
  async open(id:number,nonce:string|null){
    return getAccountsAuthPort().openTraeLogin(id,nonce);
  },
  sync:api.traeSync,
  logout:(id:number)=>post<{ok:boolean;local_cleared:boolean;remote_revoked:boolean}>(path(id)+"logout",{}),
};
