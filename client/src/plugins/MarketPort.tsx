import { MarketHost } from "../components/settings/MarketPanel";
import { h,type VNodeChild } from "vue";
import { NaiveHost } from "../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../frontend/src/theme";
import type { MarketItem } from "../api/client";
import type { useMarketPanelCatalog } from "../components/settings/MarketPanel.Catalog";
import { KINDS,openExternal,toneOf } from "../components/settings/MarketPanel.shared";
import { microShelf } from "../../../frontend/src/market/MicroShelf";
import type { MicroShelf } from "../../../frontend/src/market/microCatalog";
import { topbar,filters,catalog } from "../../../frontend/src/market/Market";
import { details,importForm } from "../../../frontend/src/market/Dialogs";
import type { Listing,ImportForm } from "../../../frontend/src/market/contract";

type Source=ReturnType<typeof useMarketPanelCatalog>;
function region(draw:()=>VNodeChild){
  return <NaiveHost className="wb-market-region" node={h(WorkbenchTheme,null,{default:draw})}/>;
}
function listing(s:Source,item:MarketItem):Listing{
  const local=item.kind==="plugin"||item.localId!=null;
  const removable=local&&item.group!=="builtin"&&item.source!=="builtin";
  return {
    id:item.id,title:item.displayName||item.name,author:item.author,category:item.category,
    description:item.descriptionZh||item.description||"暂无说明",featured:!!item.featured,
    icon:!s.iconFailed.has(item.id)&&item.iconUrl?.startsWith("https://")?item.iconUrl:undefined,
    tone:toneOf(item.name),installed:item.installed,enabled:item.enabled,busy:s.busy===item.id,locked:s.busy!==null,
    resolveConflict:item.localConflict?s.goManage:undefined,
    recent:s.recent===item.id,view:()=>s.setDetail(item),failed:()=>s.onIconFail(item.id),
    install:()=>void s.installItem(item),toggle:local?()=>void s.toggleEnabled(item):undefined,
    remove:removable?()=>s.setDropTarget(item):undefined,removeText:item.kind==="plugin"?"卸载":"删除",
  };
}

/** 输入框、视图与固定动作。文件选择、导入执行、危险确认和微应用使用宿主既有控制器。 */
export const marketViews={
  micro:(value:MicroShelf)=>region(()=>microShelf(value)),
  top(s:Source){
    return region(()=>topbar({
      kinds:KINDS.map(k=>({key:k.key,label:k.label,count:s.totals[k.key]})),kind:s.kind,query:s.query,
      changeKind:s.switchKind,spinning:s.refreshing,search:s.setQuery,refresh:()=>void s.refresh(),
      uploading:s.kind==="microapp"&&s.uploading,packagePending:s.kind==="microapp"&&s.packagePending,
      manage:s.goManage,create:()=>s.kind==="microapp"?s.importMicroAppPackage():s.setDialog(s.kind),
    }));
  },
  body(s:Source){
    return region(()=>[
      filters({labels:s.categories.map(c=>({key:c.code,label:c.label,count:c.count})),category:s.category,
        sort:s.sort,left:s.catsBefore,right:s.catsOverflow,select:s.setCategory,setSort:s.setSort,
        mount:el=>{s.catsRef.current=el instanceof HTMLDivElement?el:null;}}),
      ...catalog({
        sections:s.sections.map(sec=>({key:s.kind+":"+sec.key,label:s.showGroupTitles?sec.label:"",
          count:sec.items.length,get:i=>listing(s,sec.items[i])})),
        loading:s.loading,pending:s.loadingMore,error:s.pageError,query:s.query,label:s.current.label,
        total:s.total,have:s.items.length,more:s.page<s.lastPage,
        retry:()=>{if(s.marketKind)void s.fetchPage(s.marketKind,s.moreFailed?s.page+1:1,s.moreFailed);},
        next:()=>{if(s.marketKind&&!s.loading&&!s.loadingMore)void s.fetchPage(s.marketKind,s.page+1,true);},
      }),
    ]);
  },
  detail(s:Source){
    const item=s.detail;
    if(!item||s.dropTarget||s.activation)return null;
    return region(()=>details({
      ...listing(s,item),label:s.current.label,version:item.version,downloads:item.downloads,tags:item.tags??[],skills:item.skills??[],
      source:item.source,path:item.path,guidance:!item.localConflict&&item.installKind!=="installed",connector:item.kind==="connector",
      manage:s.goManage,close:()=>s.setDetail(null),
      external:/^https?:\/\//i.test(s.marketUrl)?()=>openExternal(s.marketUrl):undefined,
    }));
  },
  form:(v:ImportForm)=>region(()=>importForm(v)),
};

export function MarketPage(){return <MarketHost views={marketViews}/>;}
