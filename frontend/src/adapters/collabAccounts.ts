import {collaborationHttp as http} from "../../../client/src/api/client";
import type {AccountLoginState,AccountProvider,CollabAccount} from "../../../client/src/components/collaboration/model";
import {getAccountsAuthPort} from "../ports/hostPort";

export type Account=CollabAccount & {desktop_managed?:boolean;quota_supported?:boolean;local_cli?:boolean;refreshable?:boolean;switchable?:boolean;freshness?:"fresh"|"aging"|"stale"};
export type Login=Omit<AccountLoginState,"account">&{account?:Account|null};
const base="/collaboration/accounts";
const login=(id:string)=>base+"/login/"+encodeURIComponent(id);
export const accountApi={
  list:(force=false)=>http.get<Account[]>(base+(force?"?refresh=1":"?snapshot=1")),
  refreshProvider:(provider:AccountProvider,staleOnly=false)=>http.get<Account[]|{accounts:Account[];refreshed:number[];failed:{id:number;provider:string;error:string}[]}>(
    base+"?refresh=1&details=1&provider="+provider+(staleOnly?"&stale_only=1":"")),
  remove:(id:number)=>http.del<boolean>(base+"/"+id),
  rename:(id:number,label:string)=>http.patch<Account>(base+"/"+id,{label}),
  update:(id:number,action:"refresh"|"activate")=>http.post<Account>(base+"/"+id+"/"+action,{}),
  start:(body:{provider:AccountProvider;method:string;label:string;activate:boolean;api_key?:string})=>
    http.post<Login>(base+"/login/start",body),
  poll:(id:string)=>http.get<Login>(login(id)),
  cancel:(id:string)=>http.post<boolean>(login(id)+"/cancel",{}),
  complete:(id:string,code:string)=>http.post<Login>(login(id)+"/complete",{code}),
  async open(id:string,provider:AccountProvider){
    const auth=getAccountsAuthPort();
    if(provider==="antigravity")return auth.openAntigravityLogin(null,id);
    return auth.openCodexLogin(id);
  },
};
