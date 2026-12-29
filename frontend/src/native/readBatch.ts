import { post } from "../../../client/src/api/client.transport";

type Read<T=unknown>={
  path:string;
  query?:Record<string,string>;
  single:()=>Promise<T>;
};
type Part={id:string;status:number;ok:boolean;body?:unknown;error?:{code:string;message:string}};
type Settled<R extends readonly Read[]>={-readonly [K in keyof R]:PromiseSettledResult<Awaited<ReturnType<R[K]["single"]>>>};

// plan-ui02-1 同一屏的独立读取合并传输。按请求编号配对，不假设服务端按发起顺序完成。
export async function readBatch<const R extends readonly Read[]>(reads:R):Promise<Settled<R>>{
  const requests=reads.map(({path,query},i)=>({id:String(i),path:"/api"+path,query}));
  let rows:Part[];
  try{
    const response=await post<{results:Part[]}>("/batch",{requests});
    if(!Array.isArray(response?.results))throw new Error("合批回执格式不正确");
    rows=response.results;
  }catch(error){
    const status=(error as {status?:number}|null)?.status;
    if(status===404||status===405)return Promise.allSettled(reads.map(item=>item.single())) as Promise<Settled<R>>;
    return reads.map(()=>({status:"rejected",reason:error})) as Settled<R>;
  }
  const result=new Map<string,Part>();
  const duplicate=new Set<string>();
  for(const row of rows){
    if(!row||typeof row.id!=="string")continue;
    if(result.has(row.id))duplicate.add(row.id);
    result.set(row.id,row);
  }
  return Promise.allSettled(reads.map(async(item,i)=>{
    const id=String(i),row=result.get(id);
    if(!row||duplicate.has(id))throw new Error("合批回执缺失或重复");
    if(row.ok===true&&row.status>=200&&row.status<300&&row.body!=null)return row.body;
    // 兼容尚未登记该只读路由的桌面端。原接口独立鉴权，权限失败不重放。
    if(row.error?.code==="route_unavailable"||row.error?.code==="route_not_allowlisted")return item.single();
    throw new Error(row.error?.message||"读取失败");
  })) as Promise<Settled<R>>;
}
