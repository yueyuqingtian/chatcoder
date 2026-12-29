/** 两个宿主共用的微应用目录投影。只把显示和用户可选动作所需的字段交给界面。 */
export interface MicroAppRow {
  key:string;appId:string;name:string;version:string;description:string;perms:string[];sizeBytes:number;
  installed:boolean;published:boolean;author?:string;source:"local"|"import"|"community";external?:boolean;
}
type Local={
  appId:string;name:string;version:string;description?:string|null;perms?:string[]|null;sizeBytes?:number|null;
  origin?:{authorName?:string;authorId?:string;source?:string}|null;
};
type Remote={
  appId:string;name:string;version:string;desc?:string;perms?:string[];size?:number;authorName?:string;authorId?:string;
};
type External={
  id:string;name?:string;version?:string;description?:string;valid:boolean;problems:readonly string[];
};
export interface MicroShelf {
  rows:readonly MicroAppRow[];query:string;loading:boolean;busy:string|null;extBusy:string|null;
  info:string;warnings:string[];hasBridge:boolean;canPublish:boolean;canInstall:boolean;withdrawing:boolean;
  open(row:MicroAppRow):void;openExternal(row:MicroAppRow):void;inject(row:MicroAppRow):void;
  install(row:MicroAppRow):void;publish(row:MicroAppRow):void;withdraw(row:MicroAppRow):void;
}
export const sourceNames={local:"本地",import:"本地导入",community:"社区"};
export function formatBytes(n?:number|null){
  const v=Number(n);
  if(!Number.isFinite(v)||v<=0)return "—";
  if(v<1024)return v+" B";
  if(v<1024*1024)return (v/1024).toFixed(1)+" KB";
  return (v/1024/1024).toFixed(1)+" MB";
}
const itemKey=(x:Local|Remote)=>x.appId+"@"+x.version;
const permissions=(perms?:string[]|null)=>Array.isArray(perms)?perms.filter(v=>typeof v==="string"):[];
const clean=(v?:string|null)=>typeof v==="string"?v:"";

/** 版本是主键的一部分，不能把社区新版本合并到本机旧版本。
 * 外置应用有独立生命周期，即便重名也不得走安装、注入、发布和撤回。 */
export function microRows(local:readonly Local[],external:readonly External[],remote:readonly Remote[]){
  const seen=new Set<string>(),origin=new Map<string,Remote>(),out:MicroAppRow[]=[];
  for(const c of remote){
    if(!c||!clean(c.appId)||!clean(c.version))continue;
    const key=itemKey(c);
    if(!origin.has(key))origin.set(key,c);
  }
  for(const m of local){
    const key=itemKey(m);
    if(seen.has(key))continue;
    seen.add(key);
    const via=m.origin?.source;
    out.push({
      key:"local:"+key,appId:m.appId,name:clean(m.name)||m.appId,version:m.version,description:clean(m.description),
      perms:permissions(m.perms),sizeBytes:Number(m.sizeBytes)||0,installed:true,published:origin.has(key),
      author:clean(m.origin?.authorName)||clean(m.origin?.authorId)||undefined,
      source:via==="import"||via==="community"?via:"local",
    });
  }
  for(const x of external){
    out.push({
      key:"ext:"+x.id,appId:x.id,name:x.name||x.id,version:x.version||"1.0.0",
      description:x.valid?x.description||"":x.problems.join("；"),perms:[],sizeBytes:0,
      installed:true,published:false,source:"local",external:true,
    });
  }
  for(const [key,c] of origin){
    if(seen.has(key))continue;
    out.push({
      key:"community:"+key,appId:c.appId,name:clean(c.name)||c.appId,version:c.version,description:clean(c.desc),
      perms:permissions(c.perms),sizeBytes:Number(c.size)||0,installed:false,published:true,
      author:clean(c.authorName)||clean(c.authorId)||undefined,source:"community",
    });
  }
  return out;
}

export function microLookup(rows:MicroAppRow[]){
  const haystack=rows.map(v=>(v.name+" "+v.appId+" "+v.description).toLowerCase());
  return (query:string)=>{
    const q=query.trim().toLowerCase();
    return q?rows.filter((_,index)=>haystack[index].includes(q)):rows;
  };
}
