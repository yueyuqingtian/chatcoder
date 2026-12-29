import {computed,onBeforeUnmount,ref,shallowRef,watch} from "vue";
import {confirmDialog} from "../design/confirmStore";
import {api,type MarketItem,type MarketBrowseOut} from "../../../client/src/api/client";
import {installMarketEntry,removeMarketEntry,setMarketEntry,sameMarketRecord} from "../../../client/src/components/settings/marketWrites";
import {iconURL} from "../core/inventory";
import type {Listing,Detail,Sort,Kind,Choice,Filters,Shelf,Group} from "../market/contract";
import type {NativeScope} from "../native/scope";
import {getShellPort} from "../ports/hostPort";

export const categories:Record<Kind,string>={plugin:"插件",skill:"技能",connector:"连接器",microapp:"微应用"};
const tone={plugin:"amber",skill:"green",connector:"teal"};
const title=(item:MarketItem)=>item.displayName||item.name;
const pageSize=40;

export function browse(s:NativeScope,select:()=>Kind,term:()=>string,manage:()=>void){
  const category=ref(""),sort=ref<Sort>("hot"),page=ref(1),limit=ref(1),total=ref(0),degraded=ref(false);
  const items=shallowRef<MarketItem[]>([]),facets=shallowRef<Choice<string>[]>([]);
  const active=shallowRef<MarketItem>(),busy=ref(""),loading=ref(false),pending=ref(false);
  const error=ref(false),failed=ref(new Set<string>()),left=ref(false),right=ref(false);
  const counts=ref<Partial<Record<Kind,number>>>({});
  const scroller=shallowRef<HTMLElement>(),marketURL=ref("");
  let seq=0,disposed=false,timer=0,detach=()=>{},tabBoundary:HTMLElement|undefined;
  let measure=()=>{};
  function mount(candidate:unknown){
    if(!(candidate instanceof HTMLElement)){
      detach();measure=()=>{};left.value=right.value=false;
      return;
    }
    if(candidate===tabBoundary)return;
    const element=candidate;
    detach();tabBoundary=element;
    measure=()=>{
      left.value=element.scrollLeft>1;
      right.value=element.scrollWidth-element.scrollLeft-element.clientWidth>1;
    };
    const wheel=(e:WheelEvent)=>{
      if(!e.deltaY||e.ctrlKey||e.metaKey||Math.abs(e.deltaX)>Math.abs(e.deltaY))return;
      if(e.deltaY<0?!left.value:!right.value)return;
      element.scrollLeft+=e.deltaY;e.preventDefault();
    };
    const observer=new ResizeObserver(measure);observer.observe(element);
    element.addEventListener("scroll",measure,{passive:true});
    element.addEventListener("wheel",wheel,{passive:false});
    detach=()=>{
      element.removeEventListener("wheel",wheel);element.removeEventListener("scroll",measure);
      observer.disconnect();tabBoundary=undefined;
    };
    measure();
  }
  watch(facets,()=>measure(),{flush:"post"});
  onBeforeUnmount(()=>{disposed=true;seq++;clearTimeout(timer);detach();});
  function options(data:MarketBrowseOut,all:MarketItem[]){
    if(data.categories?.length)return data.categories.map(x=>({key:x.code,label:x.label,count:x.count}));
    const aggregate=new Map<string,Choice<string>>();
    for(const row of all){
      const key=row.categoryCode||row.category;if(!key)continue;
      const last=aggregate.get(key);
      aggregate.set(key,{key,label:row.category||key,count:(last?.count||0)+1});
    }
    return [...aggregate.values()];
  }
  async function fetchPage(append=false){
    const kind=select();
    if(disposed||kind==="microapp"||append&&(pending.value||loading.value||page.value>=limit.value))return;
    const token=++seq,query=term().trim(),filter=category.value,order=sort.value,n=append?page.value+1:1;
    error.value=false;loading.value=!append;pending.value=append;
    try{
      const data=await api.marketBrowse({kind,page:n,pageSize,keyword:query,category:filter==="__featured__"?"":filter,sort:order});
      if(token!==seq||disposed)return;
      if(!Array.isArray(data.items)||data.kind&&data.kind!==kind||data.page!=null&&data.page!==n||
         data.items.some(x=>!x.id||x.kind!==kind))throw Error();
      const merged=append?items.value.concat(data.items):data.items;
      const unique=Array.from(new Map(merged.map(x=>[x.id,x])).values());
      const labels=options(data,unique);
      items.value=unique;page.value=n;limit.value=data.lastPage||1;total.value=data.total??unique.length;
      degraded.value=!!data.degraded;marketURL.value=iconURL(data.marketUrl);
      if(labels.length)facets.value=labels;
      if(!filter&&!query)counts.value[kind]=total.value;
      if(active.value)active.value=unique.find(x=>x.id===active.value?.id);
    }catch{if(token===seq)error.value=true;}
    finally{if(token===seq)loading.value=pending.value=false;}
  }
  function reset(delay=0){
    ++seq;clearTimeout(timer);loading.value=pending.value=error.value=false;
    page.value=limit.value=1;items.value=[];active.value=undefined;degraded.value=false;marketURL.value="";
    if(scroller.value)scroller.value.scrollTop=0;
    if(select()==="microapp"){detach();return;}
    loading.value=true;
    timer=window.setTimeout(()=>void fetchPage(),delay);
  }
  watch(select,()=>{category.value="";sort.value="hot";facets.value=[];total.value=0;},{flush:"sync"});
  watch([select,term,sort,category],()=>reset(term().trim()?180:0),{immediate:true});
  function more(){
    const el=scroller.value;
    if(el&&el.scrollHeight-el.clientHeight-el.scrollTop<260&&!error.value)void fetchPage(true);
  }
  async function write(row:MarketItem,mode:"install"|"toggle"|"remove"){
    if(busy.value||loading.value||row.localConflict||!items.value.some(x=>sameMarketRecord(x,row)))return;
    const verb=mode==="install"?"安装":mode==="remove"?"移除":row.enabled?"停用":"启用";
    const caution=(mode==="install"||mode==="toggle"&&!row.enabled)&&row.kind!=="skill"?"插件或连接器可能运行本地程序或联网，请确认来源可信。":"";
    if(!(await confirmDialog({message:verb+"「"+title(row)+"」？"+caution,danger:mode==="remove"})))return;
    busy.value=row.id;
    try{
      if(mode==="install")await installMarketEntry(row);
      else if(mode==="toggle")await setMarketEntry(row);
      else await removeMarketEntry(row);
      if(!disposed)s.notify("已"+verb+"「"+title(row)+"」。");
    }catch{if(!disposed)s.notify("结果未确认，请到「已安装」核对，避免重复提交。");}
    finally{
      busy.value="";
      if(!disposed&&select()===row.kind)reset();
    }
  }
  function listing(row:MarketItem):Listing{
    const mutable=row.installed&&!row.localConflict;
    const removable=mutable&&row.source!=="builtin"&&row.group!=="builtin";
    return {id:row.id,title:title(row),author:row.author,description:row.descriptionZh||row.description||"",
      icon:failed.value.has(row.id)?"":iconURL(row.iconUrl),category:row.category||"",featured:!!row.featured,
      tone:tone[row.kind],installed:row.installed,enabled:row.enabled,busy:busy.value===row.id,locked:!!busy.value,
      recent:false,failed:()=>failed.value.add(row.id),view:()=>active.value=row,
      install:()=>void write(row,"install"),resolveConflict:row.localConflict?manage:undefined,
      toggle:mutable?()=>void write(row,"toggle"):undefined,remove:removable?()=>void write(row,"remove"):undefined,
      removeText:row.kind==="plugin"?"卸载":"移除"};
  }
  async function external(){
    // 与旧详情一致，只有用户点击才打开该市场；限制为无凭据的 HTTPS URL。
    const url=marketURL.value;
    if(!url)return;
    const shell=getShellPort();
    try{
      if(shell.canOpenExternal)await shell.openExternal(url);
      else window.open(url,"_blank","noopener,noreferrer");
    }catch{s.notify("未能打开市场链接。");}
  }
  function detail(row:MarketItem):Detail{
    return {...listing(row),label:categories[row.kind],version:row.version,downloads:row.installCount??row.downloads,
      tags:row.tags||[],skills:row.skills||[],source:row.source,path:row.path,guidance:!row.installed,
      connector:row.kind==="connector"||!!row.hasMcp,manage,close:()=>active.value=undefined,
      external:marketURL.value?()=>void external():undefined};
  }
  const sections=computed<Group[]>(()=>{
    let visible=items.value.filter(row=>category.value!=="__featured__"||row.featured||row.installed);
    const terms=term().trim().toLowerCase().split(/\s+/).filter(Boolean);
    if(terms.length){
      // 老版只在当前返回结果有实际命中时做本地补筛；保留后端语义检索。
      const matched=visible.filter(row=>{
        const text=[title(row),row.name,row.description,...(row.tags??[])].join(" ").toLowerCase();
        return terms.every(word=>{
          let next=0;
          for(const ch of text){if(ch===word[next])next++;if(next===word.length)return true;}
          return false;
        });
      });
      if(matched.length)visible=matched;
    }
    const ordered=visible.slice().sort((a,b)=>Number(b.installed)-Number(a.installed));
    const group=(key:string,label:string,list:MarketItem[]):Group=>({
      key,label,count:list.length,keyFor:i=>list[i].id,get:i=>listing(list[i]),
    });
    if(select()!=="connector")return [group("all","",ordered)];
    const groups={builtin:[] as MarketItem[],local:[] as MarketItem[],market:[] as MarketItem[]};
    for(const row of ordered)(row.group==="builtin"?groups.builtin:row.group==="local"?groups.local:groups.market).push(row);
    return [group("builtin","内置",groups.builtin),group("local","本机已安装",groups.local),group("market","市场精选",groups.market)];
  });
  const filters=computed<Filters>(()=>({labels:facets.value,category:category.value,sort:sort.value,left:left.value,right:right.value,
    mount,select:v=>category.value=v,setSort:v=>sort.value=v}));
  const moreAvailable=computed(()=>page.value<limit.value);
  const catalog=computed<Shelf>(()=>({sections:sections.value,query:term(),label:categories[select()],loading:loading.value,
    pending:pending.value,error:error.value,have:items.value.length,total:total.value,more:moreAvailable.value,
    retry:()=>void fetchPage(!!items.value.length&&moreAvailable.value),next:()=>void fetchPage(true)}));
  const details=computed(()=>active.value?detail(active.value):undefined);
  return {filters,catalog,details,scroller,more,total,degraded,counts,busy,loading,refresh:()=>reset()};
}
