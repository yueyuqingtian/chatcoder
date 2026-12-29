import { baseForFetch } from "../../../client/src/api/client.transport";

// plan-20261217-kernel：用户点击一次仅发一次查看请求，不能让通用 GET 重试重复唤起本机确认。
export async function revealOnce(id:number,signal:AbortSignal){
  if(!Number.isSafeInteger(id)||id<=0)throw Error("凭据编号无效");
  const response=await fetch((await baseForFetch())+"/credentials/"+id+"/reveal",{
    signal,cache:"no-store",redirect:"error",referrerPolicy:"no-referrer",
  });
  if(!response.ok)throw Error("未获准查看密钥");
  const result:unknown=await response.json();
  if(!result||typeof result!=="object"||!("api_key" in result)||typeof result.api_key!=="string")throw Error("凭据响应无效");
  return result.api_key;
}
