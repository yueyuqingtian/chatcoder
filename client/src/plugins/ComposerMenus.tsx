import { createViews } from "./viewSlots";
import { useMemo,type ForwardedRef } from "react";
import { h } from "vue";
import { NaiveHost } from "../components/ui/NaiveHost";
import type { CommandMenuProps } from "../components/composer/CommandMenu";
import type { MentionMenuProps } from "../components/composer/MentionMenu";
import { WorkbenchTheme } from "../../../frontend/src/theme";
import { glyph } from "../../../frontend/src/design/glyph";
import { candidates,type Menu,type Candidate } from "../../../frontend/src/composer-menus/Candidates";
import { fileGlyph } from "./fileGlyph";

const views = createViews("workbench.composer-candidates", { commands: candidates, mentions: candidates });
if (import.meta.hot) import.meta.hot.dispose(views.dispose);

type ListRef=ForwardedRef<HTMLDivElement>;
function mounted(ref:ListRef){
  return (el:HTMLDivElement|null)=>{if(typeof ref==="function")ref(el);else if(ref)ref.current=el;};
}
function display(draw:typeof candidates,menu:Menu){
  return <NaiveHost className="wb-candidate-port" node={h(WorkbenchTheme,null,{default:()=>draw(menu)})}/>;
}

const titles={cmd:"快捷命令",skill:"技能（$）",mcp:"连接器",plugin:"插件",microapp:"微应用"};
const icons={cmd:"draft",skill:"skills",mcp:"connector",plugin:"extensions",microapp:"microapp"};
export function Commands({source:s,port}:{source:CommandMenuProps;port:ListRef}){
  const groups=useMemo(()=>{
    const sections:Menu["groups"]=[];
    for(let i=0;i<s.items.length;i++){
      const kind=s.items[i].kind;
      if(!i||s.items[i-1].kind!==kind)sections.push({key:kind+":"+i,title:titles[kind],offset:i,length:0});
      sections[sections.length-1].length++;
    }
    return sections;
  },[s.items]);
  const draw = views.useView("commands");
  return display(draw, {
    id:s.listId,index:s.index,count:s.items.length,groups,
    get(i){
      const entry=s.items[i];
      return {key:entry.kind+":"+entry.key+":"+i,label:entry.label,detail:entry.description,icon:()=>glyph(icons[entry.kind],16)};
    },
    mount:mounted(port),indexOf:s.onIndex,pick:i=>s.onPick(s.items[i]),close:s.onClose,
    disabledCount:s.disabledMcpCount,manage:s.onManageExtensions,
    micro:s.microAppEmpty?{create:s.onCreateMicroApp,install:s.onInstallMicroApp}:undefined,
  });
}

const dateOnly=new Intl.DateTimeFormat("zh-CN",{month:"numeric",day:"numeric"});
function shortDate(text?:string|null){
  if(!text)return "";
  const date=new Date(text.replace(" ","T")+(/Z$|[+-]\d\d:\d\d$/.test(text)?"":"Z"));
  return isNaN(date.getTime())?"":dateOnly.format(date);
}
export function Mentions({source:s,port}:{source:MentionMenuProps;port:ListRef}){
  const v=s.model;
  const groups:Menu["groups"]=[];
  if(v.category!=="file")groups.push({
    key:"session",title:"会话",offset:0,length:v.sessionItems.length,loading:v.sessionLoading,error:v.sessionError,
    retry:v.retrySessions,empty:"未找到匹配会话",
    more:v.moreSessions?(v.category==="all"?"查看更多会话":"加载更多会话"):undefined,load:v.loadSessions,
  });
  if(v.category!=="session")groups.push({
    key:"file",title:"文件",offset:v.sessionItems.length,length:v.fileItems.length,loading:v.fileLoading,error:v.fileError,
    retry:v.retryFiles,empty:"未找到匹配文件",
    more:v.moreFiles?(v.category==="all"?"查看更多文件":"加载更多文件"):undefined,load:v.loadFiles,
  });
  function get(i:number):Candidate{
    const item=v.items[i];
    if(item.kind==="file"){
      const path=item.path.replaceAll("\\","/"),slash=path.lastIndexOf("/");
      return {key:"file:"+path+":"+i,label:path.slice(slash+1)||path,detail:slash>=0?path.slice(0,slash):"项目根目录",
        icon:()=>fileGlyph(path)};
    }
    const row=item.session;
    const kind=row.side_parent_id?row.side_kind==="side"?"侧边会话":"历史子会话":"主会话";
    return {key:"session:"+row.id,label:row.title||"未命名会话",date:shortDate(row.last_activity_at),
      detail:[row.project_name||"无项目",kind,row.parent_title,"#"+row.id].filter(Boolean).join(" · "),
      icon:()=>glyph("chat",16),archived:row.status==="archived"};
  }
  const draw = views.useView("mentions");
  return display(draw, {
    id:s.listId,index:s.index,count:v.items.length,groups,get,mount:mounted(port),
    indexOf:s.onIndex,pick:i=>s.onPick(v.items[i]),close:s.onClose,
    filters:{
      category:v.category,archived:v.archived,allProjects:v.allProjects,
      select:value=>{v.setCategory(value);s.onIndex(0);},
      archive:value=>{v.setArchived(value);s.onIndex(0);s.onFocusInput();},
      projects:value=>{v.setAllProjects(value);s.onIndex(0);s.onFocusInput();},
    },
  });
}
