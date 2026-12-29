import { createPortal } from "react-dom";
import { useState } from "react";
import { h } from "vue";
import { PageActions,Button } from "../../components/ui";
import { InstalledDialogs } from "../../components/settings/InstalledDialogs";
import { useInstalledPanelInventory } from "../../components/settings/InstalledPanel.Inventory";
import { communityDesk } from "./communityDesk";
import { CommunitySettings } from "../../../../frontend/src/installed/Community";
import { CordisDirectory } from "./CordisDirectory";
import { LocalExtensionsPort } from "../LocalExtensionsPort";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { Installed } from "../../../../frontend/src/plugins/installed";
import type { InventoryActions,InventoryView } from "../../../../frontend/src/core/inventory";

import { useEffect,useRef } from "react";
import type { VNodeChild } from "vue";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { api,type McpServerOut,type SkillOut } from "../../api/client";
import { get } from "../../api/client.transport";
import { useChatStore } from "../../store/chat";
import { KIND_META,SOURCE_LABEL,notify } from "../../components/settings/InstalledPanel.shared";
import { connectionLabel,iconURL,type Row } from "../../../../frontend/src/core/inventory";
import { Detail } from "../../../../frontend/src/installed/Detail";
import { Repositories } from "../../../../frontend/src/installed/Repository";
import { importForm } from "../../../../frontend/src/market/Dialogs";
import "../../../../frontend/src/market/market.css";
import type { Projection,Tool,Resource,RepositoryList } from "../../../../frontend/src/installed/contract";

type State=ReturnType<typeof useInstalledPanelInventory>;
function modal(draw:()=>VNodeChild){
  return <NaiveHost node={h(WorkbenchTheme,null,{default:draw})} className="wb-installed-overlay"/>;
}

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

function ResourceDialog({source,row}:{source:State;row:Row}){
  const [detail,setDetail]=useState<Projection>();
  const [error,setError]=useState(false),[epoch,retry]=useState(0);
  const {kind,dbId,name}=row;
  const identity=useRef(row);
  useEffect(()=>{
    const ctrl=new AbortController();
    setError(false);
    void projection(identity.current,ctrl.signal).then(next=>{if(!ctrl.signal.aborted)setDetail(next);})
      .catch(()=>{if(!ctrl.signal.aborted)setError(true);});
    return ()=>ctrl.abort();
  },[epoch]);
  const item:Resource={
    kind,name,title:row.displayName,icon:iconURL(row.iconUrl),type:KIND_META[kind].label,
    source:SOURCE_LABEL[row.source]||row.source||"其他",enabled:row.enabled,
    description:row.description,detail,error,busy:source.loading||!!source.busy,
    retry:()=>retry(n=>n+1),close:()=>source.setDetail(null),
    remove:row.external||row.source==="builtin"?undefined:()=>{source.setDetail(null);source.setDropTarget(row);},
    toggle:kind==="microapp"?undefined:()=>void source.toggleEnabled(row),
    save:kind==="skill"&&dbId!=null?async draft=>{
      const saved=await api.updateSkill(dbId,{trigger:draft});
      if(saved.id!==dbId||saved.name!==name)return false;
      setDetail(prev=>prev?.kind==="skill"?{...prev,trigger:saved.trigger??""}:prev);
      return true;
    }:undefined,
    refresh:kind==="connector"&&dbId!=null?async()=>{
      const state=useChatStore.getState();
      const path=state.projects.find(p=>p.id===state.currentProjectId)?.path;
      const result=await api.refreshMcpTools(dbId,path);
      if(!result.ok||result.server?.id!==dbId||result.server.name!==name)return false;
      const tools=toolsOf(result.server);
      setDetail(prev=>prev?.kind==="connector"?{...prev,tools}:prev);
      return true;
    }:undefined,
  };
  return modal(()=>h(Detail,{item}));
}

function origin(url:string){
  try{
    const parsed=new URL(url);
    if(["https:","http:","ssh:"].includes(parsed.protocol))return parsed.host;
  }catch{/* 本机地址、scp 格式与不规范链接只展示仓库名。 */}
  return "Git";
}
function RepositoryDialog({source:s}:{source:State}){
  const lock=useRef(false);
  async function action(id:string,run:()=>Promise<void>){
    if(lock.current||s.repoBusy!==null)return;
    lock.current=true;
    s.setRepoBusy(id);
    try{await run();}
    catch{notify("仓库操作未完成，请检查来源和连接。");}
    finally{lock.current=false;s.setRepoBusy(null);}
  }
  const pick=s.repoSkills;
  const view:RepositoryList={
    url:s.repoUrl,edit:s.setRepoUrl,busy:s.repoBusy!==null,loading:s.repoLoading,
    error:s.repoError,retry:()=>void s.loadRepos(),
    close:()=>{s.setRepoOpen(false);s.setRepoSkills(null);s.setRepoUrl("");},
    create:()=>void action("add",async()=>{
      await api.createSkillRepo({url:s.repoUrl.trim()});s.setRepoUrl("");await s.loadRepos();
    }),
    repos:s.repos.map(r=>({
      id:r.id,name:r.name,origin:origin(r.url),count:r.skill_count,
      sync:()=>void action(r.id,async()=>{
        const res=await api.syncSkillRepo(r.id);
        s.setRepoSkills({repoId:r.id,skills:res.skills});
      }),
      forget:()=>void action(r.id,async()=>{
        await api.deleteSkillRepo(r.id);
        if(pick?.repoId===r.id)s.setRepoSkills(null);
        await s.loadRepos();
      }),
    })),
    selected:pick?{title:s.repos.find(r=>r.id===pick.repoId)?.name||"已同步",
      items:pick.skills.map(item=>({
        name:item.name,label:item.display_name||item.name,description:item.description||"",
        add:()=>void action(item.name,async()=>{
          await api.importRepoSkill(pick.repoId,item.name);
          await s.load();
          notify("已导入技能「"+(item.display_name||item.name)+"」");
        }),
      })),
    }:undefined,
  };
  return modal(()=>h(Repositories,{view}));
}

export default function InstalledPage(){
  const state=useInstalledPanelInventory(true);
  const [question,ask]=useState<{title:string;message:string;run:()=>Promise<void>}|null>(null);
  const [pending,setPending]=useState(false);
  const row=state.detail;
  const [target,attach]=useState<HTMLElement|null>(null);
  const {desktop,includeDesktop,filterTabs:tabCounts,sourceOptions:sources}=state;
  const catalog=desktop.desk;
  const view:InventoryView={
    selection:state.kindFilter,tabs:tabCounts,source:state.sourceFilter,sources,
    query:state.query,groups:state.grouped,busy:state.busy!==null||pending,loading:state.loading,
    issues:state.loadError.length,count:state.filtered.length,installed:state.rows.length,
    dsh:state.visibleDesktop,
  };
  const host:InventoryActions={
    filter:state.setKindFilter,source:state.setSourceFilter,query:state.setQuery,
    open:state.setDetail,remove:state.setDropTarget,configure:row=>void state.openConfig(row),
    stop:row=>void state.stopExternal(row),toggle:state.requestToggle,
    add(value){
      if(value==="repository")state.setRepoOpen(true);
      else if(value==="scanSkills")ask({title:"扫描本机技能",message:"将扫描技能目录并更新已安装清单。",run:state.scanSkills});
      else if(value==="scanMcp")ask({title:"扫描本机 MCP 配置",message:"将扫描并导入本机连接器配置，默认不启用。",run:state.scanMcp});
      else if(value==="refresh")void state.load();
      else state.setDialog(value);
    },
    market:state.gotoMarket,target:attach,
  };
  const node=h(WorkbenchTheme,null,{default:()=>h(Installed,{view,host},{community:()=>h(CommunitySettings,{desk:communityDesk()})})});
  return <div className="inst-page">
    <PageActions><Button variant="secondary" size="sm" onClick={host.market}>市场</Button></PageActions>
    <NaiveHost node={node} className="wb-installed-port"/>
    {target&&createPortal(<>
      {state.showCordis&&!state.query&&!state.sourceFilter&&<LocalExtensionsPort/>}
      {includeDesktop&&(!catalog.query||view.dsh>0)&&<CordisDirectory source={desktop}/>}
    </>,target)}
    <InstalledDialogs source={state}
      inspector={row?<ResourceDialog key={JSON.stringify([row.key,row.name])} source={state} row={row}/>:null}
      repository={state.repoOpen?<RepositoryDialog source={state}/>:null}
      render={form=>modal(()=>importForm(form))}/>
    <ConfirmDialog open={!!question} title={question?.title||"确认"} message={question?.message||""}
      confirmLabel="继续" onCancel={()=>ask(null)} onConfirm={()=>{
        if(!question||pending)return;
        ask(null);setPending(true);
        void question.run().finally(()=>setPending(false));
      }}/>
  </div>;
}
