import {post} from "../../../client/src/api/client.transport";
import {api} from "../../../client/src/api/client";

export interface ImportData {
  region:string;
  access_token:string;
  expires_at:string;
  profile_arn?:string;
}
export async function readLogin(file:File,target:string):Promise<ImportData>{
  if(!file.size||file.size>65536)throw Error();
  const value:unknown=JSON.parse(await file.text());
  if(!value||typeof value!=="object"||Array.isArray(value))throw Error();
  const data=value as Record<string,unknown>;
  const region=data.region,token=data.accessToken??data.access_token,profile=data.profileArn??data.profile_arn;
  const expiry=data.expiresAt??data.expires_at;
  if(typeof region!=="string"||!/^[a-z]{2}(?:-[a-z]+){1,2}-[1-9]$/.test(region)||region.length>32||
    target!=="https://q."+region+".amazonaws.com"||typeof token!=="string"||!/^[!-~]{12,16384}$/.test(token)||
    (profile!=null&&(typeof profile!=="string"||profile.length>300||!/^arn:aws:[a-zA-Z0-9_:./-]+$/.test(profile)))||
    typeof expiry!=="string"||!/(Z|[+-]\d\d:\d\d)$/.test(expiry)||!(Date.parse(expiry)>Date.now()+5000))throw Error();
  // plan-20261217-kernel：文件只能由用户选择，刷新信息和无关账号字段不跨进程传递。
  return {region,access_token:token,expires_at:new Date(expiry).toISOString(),profile_arn:profile??undefined};
}
export const kiro={
  start:(id:number,data:ImportData)=>post<{status:string;region?:string}>("/providers/"+id+"/kiro/login/start",data),
  status:api.kiroLoginStatus,
  quota:api.kiroQuota,
  sync:api.kiroSync,
  cancel:api.kiroLoginCancel,
  logout:api.kiroLogout,
};
