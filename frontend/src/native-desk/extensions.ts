import {ref,shallowRef,computed,onMounted,onBeforeUnmount} from "vue";
import {confirmDialog} from "../design/confirmStore";
import {externalList,openExternalApp} from "./microMarket";
import {useMarketImport} from "./marketImport";
import {repositories} from "./repos";
import {api,type McpServerOut,type SkillOut} from "../../../client/src/api/client";
import {openMicroAppWindow,microAppWindowAvailable} from "../../../client/src/utils/microappWindowCore";
import {get} from "../../../client/src/api/client.transport";
import {reservedConnector,type DeskConnector} from "../core/deskConnector";
import {cordisLibrary,DSH_SOURCE} from "./cordis";
import {connectionLabel,iconURL,type InventoryView,type InventoryActions,type Row,type InstKind} from "../core/inventory";
import {getMicroAppsExtPort} from "../ports/hostPort";
import type {Resource,Projection,Tool} from "../installed/contract";
import type {NativeScope} from "../native/scope";

function toolsOf(server:McpServerOut):Tool[]{
  if(!Array.isArray(server.tools))return [];
  return server.tools.map(t=>({
    name:typeof t?.name==="string"?t.name:"未命名",
    description:typeof t?.description==="string"?t.description:"",
  }));
}

// 按需加载。旧服务忽略 id 过滤时仅选择 id 与名称均相符的记录，正文、env、args、URL 查询均不入视图。
async function projection(row:Row,signal:AbortSignal):Promise<Projection>{
  const {kind,name,dbId:id}=row;
  if(id!=null&&kind==="skill"){
    const data=await get<SkillOut[]>("/skills?id="+id,signal);
    const s=data.find(x=>x.id===id&&x.name===name);
    if(!s)throw Error();
    return {kind,path:s.path||"",length:s.content?.length||0,trigger:s.trigger??""};
  }
  if(id!=null&&kind==="connector"){
    const data=await get<McpServerOut[]>("/mcp-servers?id="+id,signal);
    const s=data.find(x=>x.id===id&&x.name===name);
    if(!s)throw Error();
    return {kind,path:connectionLabel(s),transport:s.transport,tools:toolsOf(s)};
  }
  return {kind:"plain",path:row.path||""};
}


const types:Record<InstKind,string>={plugin:"插件",skill:"技能",connector:"连接器",microapp:"微应用"};
const labels:Record<string,string>={
  qoder:"Qoder 市场",claude:"本机扫描",codex:"本机扫描",codebuddy:"本机扫描",
  cursor:"本机扫描",trae:"本机扫描",chatcoder:"本机扫描",
  builtin:"内置",custom:"手动添加",repo:"技能仓库",plugin:"插件贡献",
  local:"本机安装",installed:"本机安装",market:"市场",import:"本地导入",community:"社区",
};
function canonicalSource(input:unknown,fallback:string){
  const raw=typeof input==="string"?input.trim():"",key=raw.toLowerCase();
  return Object.hasOwn(labels,key)?key:raw.slice(0,160)||fallback;
}
function sourceLabel(source:string){
  return Object.hasOwn(labels,source)?labels[source]:source===DSH_SOURCE?"其他来源":source||"其他";
}
const marketIconOf=(meta:{market_icon_url:string}|null)=>iconURL(meta?.market_icon_url);
export function useExtensions(s:NativeScope){
  const apps=shallowRef<Awaited<ReturnType<typeof api.listMicroApps>>["apps"]>([]);
  const rows=shallowRef<Row[]>([]),loading=ref(false),busy=ref(false),issues=ref(0);
  const configuring=ref<string>();
  const database=computed(()=>configuring.value?rows.value.find(r=>r.key===configuring.value&&r.kind==="connector"&&r.name==="database"):undefined);
  const slot=shallowRef<HTMLElement|null>(null),selection=ref<InventoryView["selection"]>("all"),source=ref(""),query=ref("");
  const connector=shallowRef(reservedConnector([],true));
  function connectorInfo():DeskConnector{
    const state=connector.value,phase=state.phase;
    const target=state.id===undefined?undefined:rows.value.find(r=>r.kind==="connector"&&r.dbId===state.id&&r.name==="dsh-plugins");
    return {
      ...state,disabled:loading.value||busy.value,
      action:phase==="inactive"&&target?"启用连接器":phase==="active"||phase==="conflict"?"查看连接器":"重新检查",
      run(){
        if(loading.value||busy.value||connector.value!==state)return;
        if(phase==="inactive"&&target){toggle(target);return;}
        if(phase==="active"||phase==="conflict"){selection.value="connector";source.value="";query.value="dsh-plugins";return;}
        void load();
      },
    };
  }
  const cordis=cordisLibrary(()=>query.value,()=>[],connectorInfo);
  const dshOpen=computed(()=>(selection.value==="all"||selection.value==="plugin")&&(!source.value||source.value===DSH_SOURCE));
  const row=shallowRef<Row>(),detail=shallowRef<Projection>(),error=ref(false);
  let pending:AbortController|undefined,request:AbortController|undefined;
  async function load(){
    pending?.abort();const signal=(pending=new AbortController()).signal;
    loading.value=true;issues.value=0;
    const tasks=await Promise.allSettled([api.pluginInstalled(),api.skillInventory(signal),api.serverInventory(signal),api.listMicroApps(),externalList()]);
    if(signal.aborted)return;
    const [p,k,c,m,ext]=tasks;
    issues.value=tasks.filter(t=>t.status==="rejected").length;
    const plugins=p.status==="fulfilled"?p.value:[],skills=k.status==="fulfilled"?k.value:[],connectors=c.status==="fulfilled"?c.value:[];
    connector.value=reservedConnector(connectors,c.status==="rejected");
    const microApps=m.status==="fulfilled"&&Array.isArray(m.value?.apps)?m.value.apps:[];
    const out: Row[] = [];
    for (const p of plugins) {
      out.push({
        key: `plugin:${p.name}`, kind: "plugin", name: p.name,
        displayName: p.displayName || p.name,
        description: p.descriptionZh || p.description || "",
        enabled: !!p.enabled,
        source: canonicalSource(p.marketplaceName,"local"),
        iconUrl: p.logo || "",
        path: p.path,
      });
    }
    for (const s of skills) {
      out.push({
        key: `skill:${s.id}`, kind: "skill", name: s.name, dbId: s.id,
        displayName: s.display_name || s.name,
        description: s.description || "",
        enabled: s.is_active&&s.auto_load!==false,
        source: canonicalSource(s.source,"custom"),
        iconUrl: marketIconOf(s.meta),
      });
    }
    for (const m of connectors) {
      out.push({
        key: `connector:${m.id}`, kind: "connector", name: m.name, dbId: m.id,
        displayName: m.display_name || m.name,
        description: m.description || m.transport || "",
        enabled: m.is_active,
        source: canonicalSource(m.source,"custom"),
        iconUrl: marketIconOf(m.meta),
      });
    }
    // plan-693-2868（P4b）：微应用行。`enabled: true` 只是「已安装」的占位——
    // 微应用没有启停语义（装上即可注入），行内不渲染 Switch（见下方渲染处）。
    for (const m of microApps) {
      out.push({
        key: `microapp:${m.appId}`, kind: "microapp", name: m.appId,
        displayName: m.name || m.appId,
        description: m.description || "",
        enabled: true,
        // `.origin.json` 缺失时后端已回落 local，这里再兜一次
        source: canonicalSource(m.origin?.source,"local"),
        path: m.path || undefined,
      });
    }

    if(ext.status==="fulfilled")for(const x of ext.value){
      out.push({key:"microext:"+x.id,kind:"microapp",name:x.id,displayName:x.name||x.id,
        description:x.problems.length?"声明问题："+x.problems.join("；"):x.description||"",
        enabled:true,source:"local",path:x.dir,external:true,running:x.state==="running"});
    }
    apps.value=microApps;rows.value=out;loading.value=false;
    if(row.value)row.value=out.find(r=>r.key===row.value?.key&&r.name===row.value?.name);
  }
  onMounted(load);onBeforeUnmount(()=>{request?.abort();pending?.abort();});
  // 来源来自本次已加载的整个目录，不随当前关键词、类型或分组收窄。
  const sources=computed(()=>{
    const names=new Set(rows.value.map(row=>sourceLabel(row.source)));
    if(cordis.rows.value.length)names.add(DSH_SOURCE);
    return [...names].sort((a,b)=>a.localeCompare(b,"zh-Hans-CN"));
  });
  const view=computed<InventoryView>(()=>{
    const all=rows.value,term=query.value.trim().toLowerCase(),kind=selection.value;
    const filtered=all.filter(r=>(r.kind===kind||kind==="all")&&(!term||(r.name+" "+r.description+" "+r.displayName).toLowerCase().includes(term)));
    const deskCount=cordis.rows.value.length;
    const groups=new Map<string,Row[]>();let count=0;
    for(const r of filtered){
      const label=sourceLabel(r.source);
      if(source.value&&source.value!==label)continue;
      const items=groups.get(label)||[];items.push(r);groups.set(label,items);count++;
    }
    const tabs:InventoryView["tabs"]=[{key:"all",label:"全部",n:all.length+deskCount}];
    for(const key of Object.keys(types) as InstKind[])tabs.push({key,label:types[key],n:all.filter(r=>r.kind===key).length+(key==="plugin"?deskCount:0)});
    return {selection:kind,tabs,source:source.value,sources:sources.value,query:query.value,groups:[...groups.entries()],
      busy:busy.value,loading:loading.value,issues:issues.value,count,installed:all.length+deskCount,dsh:dshOpen.value?cordis.matches().length:0};
  });
  async function open(item:Row){
    request?.abort();const signal=(request=new AbortController()).signal;
    row.value=item;detail.value=undefined;error.value=false;
    try{const v=await projection(item,signal);if(!signal.aborted)detail.value=v;}
    catch{if(!signal.aborted)error.value=true;}
  }
  async function mutate(operation:()=>Promise<boolean>){
    if(busy.value||loading.value)return false;
    busy.value=true;
    try{
      if(!await operation())throw Error();await load();
      return true;
    }catch{await load();s.notify("变更未确认，请检查已安装列表。");return false;}
    finally{busy.value=false;}
  }
  async function toggle(item:Row){
    const enabled=!item.enabled,id=item.dbId;
    if(item.kind==="microapp"||!(await confirmDialog({message:(enabled?"启用":"停用")+"「"+item.displayName+"」？"})))return;
    void mutate(async()=>{
      if(item.kind==="plugin"){
        const r=await api.pluginSetEnabled(item.name,enabled);
        return r.ok&&r.name===item.name&&r.enabled===enabled;
      }
      if(id==null)return false;
      const r=item.kind==="skill"?await api.updateSkill(id,enabled?{is_active:true,auto_load:true}:{is_active:false}):
        await api.updateMcpServer(id,{is_active:enabled});
      return r.id===id&&r.name===item.name&&r.is_active===enabled;
    });
  }
  async function remove(item:Row){
    if(item.external||item.source==="builtin"||!(await confirmDialog({message:"从本机移除「"+item.displayName+"」？",danger:true})))return;
    void mutate(async()=>{
      if(item.kind==="plugin"){const r=await api.pluginUninstall(item.name);return r.ok&&r.name===item.name;}
      if(item.kind==="microapp"){const r=await api.removeMicroApp(item.name,"all");return r.ok&&r.appId===item.name&&r.appRemoved===true;}
      if(item.dbId==null)return false;
      return item.kind==="skill"?(await api.deleteSkill(item.dbId)).ok:(await api.deleteMcpServer(item.dbId)).ok;
    });
  }
  const imports=useMarketImport(()=>void load(),msg=>s.notify(msg));
  const repos=repositories(load,msg=>s.notify(msg));
  async function stop(item:Row){
    if(!item.external||!item.running||!(await confirmDialog({message:"停止「"+item.displayName+"」的本地进程？",danger:true})))return;
    void mutate(async()=>!!(await getMicroAppsExtPort().stop(item.name))?.ok);
  }
  const host:InventoryActions={
    target:el=>slot.value=el,market:()=>s.navigate("market"),filter:v=>{selection.value=v;},
    query:v=>query.value=v,source:v=>source.value=v,open,remove,configure:item=>{if(item.name==="database"&&item.kind==="connector")configuring.value=item.key;},stop,toggle,
    add(v){
      if(v==="refresh"){void load();return;}
      if(v==="scanSkills"||v==="scanMcp"){
        void (async()=>{
          if(!(await confirmDialog({message:v==="scanSkills"?"扫描本机技能并更新清单？":"扫描本机连接器并导入新配置？默认保持停用。"})))return;
          void mutate(async()=>{
            if(v==="scanSkills"){await api.scanSkills();return true;}
            const entries=await api.scanMcpServers();
            const used=new Set((await api.serverInventory(new AbortController().signal)).map(x=>x.name.trim().toLowerCase()));
            for(const x of entries){
              const key=x.name.trim().toLowerCase();
              if(!key||used.has(key))continue;
              const saved=await api.createMcpServer({name:x.name,transport:x.transport,command:x.command||undefined,args:x.args,env:x.env||undefined,url:x.url||undefined,is_active:false});
              // 停在未确认的一项，不把部分导入或已启用连接器解释成完全成功。
              if(!Number.isSafeInteger(saved?.id)||saved.id<=0||saved.name!==x.name||saved.is_active!==false)return false;
              used.add(key);
            }
            return true;
          });
        })();
        return;
      }
      if(v==="repository")repos.open();else imports.show(v);
    },
  };
  function resource(item:Row):Resource{
    const id=item.dbId,app=!item.external&&item.kind==="microapp"&&apps.value.find(a=>a.appId===item.name);
    return {kind:item.kind,name:item.name,title:item.displayName,icon:iconURL(item.iconUrl),type:types[item.kind],
      source:sourceLabel(item.source),description:item.description,enabled:item.enabled,detail:detail.value,
      error:error.value,busy:busy.value,retry:()=>void open(item),close:()=>{row.value=undefined;request?.abort();},
      launch:item.external&&microAppWindowAvailable()?()=>{
        void openExternalApp(item.name,s.sessionId,s.notify).catch(()=>s.notify("无法启动本地微应用。"));
      }:app&&microAppWindowAvailable()?()=>{
        void openMicroAppWindow({appId:app.appId,version:app.version,entry:app.entry||undefined,
          sessionId:s.sessionId,name:app.name},s.notify).catch(()=>s.notify("无法打开微应用。"));
      }:undefined,
      save:item.kind==="skill"&&id!=null?trigger=>mutate(async()=>{
        const updated=await api.updateSkill(id,{trigger});
        if(updated.id!==id||updated.name!==item.name||(updated.trigger??"")!==trigger)return false;
        if(row.value===item&&detail.value?.kind==="skill")detail.value={...detail.value,trigger};
        return true;
      }):undefined,
      refresh:item.kind==="connector"&&id!=null?()=>mutate(async()=>{
        const path=s.projects.find(q=>q.id===s.projectId)?.path;
        const updated=await api.refreshMcpTools(id,path);
        if(!updated.ok||updated.server?.id!==id||updated.server.name!==item.name)return false;
        if(row.value===item&&detail.value?.kind==="connector")detail.value={...detail.value,tools:toolsOf(updated.server)};
        return true;
      }):undefined,
      remove:item.external||item.source==="builtin"?undefined:()=>remove(item),toggle:item.kind==="microapp"?undefined:()=>toggle(item),
    };
  }
  const local=computed(()=>selection.value==="all"&&!query.value&&!source.value);
  const control=computed(()=>({
    active:!!database.value?.enabled,busy:busy.value||loading.value,
    toggle:()=>{if(database.value)toggle(database.value);},
  }));
  return {slot,host,view,local,dshOpen,row,database,control,configuring,resource,
    cordis,repository:repos.view,importForm:imports.form};
}
export {default as NativeExtensions} from "../features/settings/Extensions.vue";
