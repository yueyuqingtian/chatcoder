import { api, type MarketItem } from "../../api/client";
import { verifyLinks } from "./catalogProof";

type Target=Pick<MarketItem,"installed"|"enabled"|"installKind"|"name"|"localId">;
type Installed=Awaited<ReturnType<typeof api.marketInstall>>;

// 本机登记名称可能与市场展示名不同。只认明确回执和匹配的目录，不自动重试写入。
function requireRecord(ok:unknown):asserts ok{
  if(!ok)throw new Error("结果未确认。请到「已安装」核对，避免重复提交。");
}

export function sameMarketRecord(a:MarketItem,b:MarketItem){
  return a.id===b.id&&a.kind===b.kind&&a.name===b.name&&a.localId===b.localId
    &&a.enabled===b.enabled&&a.installed===b.installed&&a.source===b.source&&a.path===b.path
    &&a.installKind===b.installKind&&a.marketId===b.marketId&&a.group===b.group
    &&a.localName===b.localName&&a.localConflict===b.localConflict;
}

function registered(row:Target):Target{
  requireRecord(row.name&&typeof row.name==="string"&&typeof row.enabled==="boolean"&&row.installed===true);
  return row;
}

async function readLocal(kind:MarketItem["kind"],name:string,id?:number):Promise<Target>{
  if(kind==="plugin"){
    const found=(await api.pluginInstalled()).filter(p=>p.name===name);
    requireRecord(found.length===1);
    const p=found[0]!;
    requireRecord(p.installed===true&&typeof p.enabled==="boolean");
    return registered({name:p.name,enabled:p.enabled,installed:p.installed,installKind:"installed"});
  }
  const signal=new AbortController().signal;
  const rows=kind==="skill"?await api.skillInventory(signal,id):await api.serverInventory(signal,id);
  // 旧版可能无视 id 过滤；按编号唯一再比对名称，不能仅挑出一个同名项就算匹配。
  const matches=rows.filter(it=>id==null?it.name===name:it.id===id);
  requireRecord(matches.length===1&&matches[0]!.name===name);
  const item=matches[0]!;
  requireRecord(Number.isSafeInteger(item.id)&&item.id>0&&typeof item.is_active==="boolean");
  return registered({name:item.name,localId:item.id,installed:true,installKind:"installed",
    enabled:item.is_active&&(kind!=="skill"||item.auto_load!==false)});
}

export async function installMarketEntry(item:MarketItem){
  requireRecord(!item.installed&&!item.localConflict);
  let reply:Installed;
  if(item.installKind==="scan"){
    requireRecord(item.kind==="plugin"&&item.path);
    reply={...await api.pluginInstallDir(item.path),kind:"plugin"};
  }else{
    const ident=item.id.slice(item.id.indexOf(":")+1);
    requireRecord(item.id.startsWith(item.kind+":")&&ident&&!ident.startsWith("local:")
      &&(!item.marketId||item.marketId===ident));
    reply=await api.marketInstall({kind:item.kind,ident,displayName:item.displayName,description:item.description});
  }
  requireRecord(reply?.ok===true&&reply.kind===item.kind&&typeof reply.name==="string"&&reply.name.trim());
  // 客户端不能推断安装后启用状态。不同宿主、历史设置和每种插件的默认值都可能不同。
  const record=await readLocal(item.kind,reply.name,reply.skillId);
  return {reply,record};
}

function hasLocalId(item:MarketItem):item is MarketItem & {localId:number}{
  return Number.isSafeInteger(item.localId)&&Number(item.localId)>0;
}

// 目录展示名、远端标识与本机登记名是三个不同概念；有歧义时不发起写操作。
type Registration={name:string;marketId?:string};
async function resolvePlugin(item:MarketItem):Promise<Registration>{
  requireRecord(item.id.startsWith("plugin:"));
  const local=item.id.startsWith("plugin:local:")||item.group==="local";
  const key=local?"":item.id.slice("plugin:".length);
  const rows=await api.pluginInstalled();
  // 服务端按 name、市场标识与 id 后缀定位。写前再次检查所有别名是否仍唯一指向本机登记；
  // 不能只认卡片中的 localName，后到的新登记可能已和该别名冲突。
  const keys=new Set([item.name,key,item.marketId].filter(Boolean));
  const matches=rows.filter(p=>local?p.name===item.name:
    keys.has(p.name)||"marketId" in p&&typeof p.marketId==="string"&&keys.has(p.marketId));
  requireRecord(matches.length===1);
  const row=matches[0]!;
  requireRecord(row.installed===true&&row.enabled===item.enabled&&typeof row.name==="string"&&row.name.trim());
  const marketId="marketId" in row&&typeof row.marketId==="string"?row.marketId:undefined;
  if(!local&&item.localName==null&&marketId)requireRecord(marketId===key);
  if(item.localName!=null)requireRecord(item.localName===row.name);
  return {name:row.name,marketId};
}

export function matchesRegistration(row:MarketItem,reg:Registration){
  return row.kind==="plugin"&&row.installed&&!row.localConflict&&(
    row.localName!=null?row.localName===reg.name:
      row.name===reg.name||!!reg.marketId&&row.id==="plugin:"+reg.marketId);
}

async function verifyPlugin(name:string,enabled?:boolean){
  const signal=new AbortController().signal;
  const [plugins,skills,connectors]=await Promise.all([
    api.pluginInstalled(),api.skillInventory(signal),api.serverInventory(signal),
  ]);
  const rows=plugins.filter(p=>p.name===name);
  requireRecord(enabled===undefined?rows.length===0:
    rows.length===1&&rows[0]!.installed===true&&rows[0]!.enabled===enabled);
  requireRecord(verifyLinks(skills,name,enabled)&&verifyLinks(connectors,name,enabled));
}

function localOwner(item:MarketItem,saved:{name:string;meta?:Record<string,unknown>|null}){
  if(item.localName!=null)return saved.name===item.localName;
  if(saved.name===item.name)return true;
  const remote=item.id.slice(item.id.indexOf(":")+1);
  return !!saved.name&&!!remote&&!item.id.startsWith(item.kind+":local:")&&saved.meta?.market_id===remote;
}

/** 确认期间可能有人改名、手动绑定或移除。只读目标摘要，发生漂移时先刷新，绝不按旧编号写。 */
async function checkTarget(item:MarketItem & {localId:number}){
  const name=item.localName??item.name;
  requireRecord(typeof name==="string"&&name.trim()&&typeof item.enabled==="boolean");
  const current=await readLocal(item.kind,name,item.localId);
  requireRecord(current.enabled===item.enabled);
}

export async function setMarketEntry(item:MarketItem){
  requireRecord(!item.localConflict&&item.installed&&typeof item.enabled==="boolean");
  const enabled=!item.enabled;
  if(item.kind==="plugin"){
    const reg=await resolvePlugin(item);
    const saved=await api.pluginSetEnabled(reg.name,enabled);
    requireRecord(saved?.ok===true&&saved.name===reg.name&&saved.enabled===enabled);
    await verifyPlugin(reg.name,enabled);
    return {enabled,reg};
  }else{
    requireRecord(hasLocalId(item));
    await checkTarget(item);
    const id=item.localId;
    if(item.kind==="skill"){
      const saved=await api.updateSkill(id,enabled?{is_active:true,auto_load:true}:{is_active:false});
      requireRecord(saved?.id===id&&localOwner(item,saved)&&saved.is_active===enabled&&(!enabled||saved.auto_load===true));
      requireRecord((await readLocal("skill",saved.name,id)).enabled===enabled);
    }else{
      const saved=await api.updateMcpServer(id,{is_active:enabled});
      requireRecord(saved?.id===id&&localOwner(item,saved)&&saved.is_active===enabled);
      requireRecord((await readLocal("connector",saved.name,id)).enabled===enabled);
    }
  }
  return {enabled,reg:undefined};
}

export async function removeMarketEntry(item:MarketItem){
  requireRecord(!item.localConflict&&item.installed&&item.source!=="builtin"&&item.group!=="builtin");
  if(item.kind==="plugin"){
    const {name}=await resolvePlugin(item);
    const reply=await api.pluginUninstall(name);
    requireRecord(reply?.ok===true&&reply.name===name);
    await verifyPlugin(name);
    return;
  }
  requireRecord(hasLocalId(item));
  await checkTarget(item);
  const skill=item.kind==="skill";
  const result=await (skill?api.deleteSkill:api.deleteMcpServer)(item.localId);
  requireRecord(result?.ok===true);
  const list=await (skill?api.skillInventory:api.serverInventory)(new AbortController().signal,item.localId);
  requireRecord(!list.some(it=>it.id===item.localId));
}
