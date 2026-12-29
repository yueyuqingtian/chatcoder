/** dsh-v0.3.0-rc.2: sidebar.right.tab.guide.actions 的根级列表契约。
 * 此处只组合本地静态审核的动作。不是任意 npm 插件的运行时。 */
import { actionLinker,actionOutlet,providers,type PinnedAction } from "./pinnedActions";

export const GUIDE_ACTIONS="sidebar.right.tab.guide.actions";
export const RIGHT_MODULE=providers[GUIDE_ACTIONS];
export interface GuideProps {
  readonly entries:readonly {readonly id:string;readonly label:string;readonly pinned:boolean}[];
  readonly onOpen:(id:string)=>void;
  readonly onPinnedChange:(id:string,pinned:boolean)=>void;
  readonly onDismiss:()=>void;
}
export type GuideAction<T>=PinnedAction<typeof GUIDE_ACTIONS,T>;
export const guideLinker=<T>(allowed:readonly GuideAction<T>[])=>actionLinker(GUIDE_ACTIONS,allowed);
export const guideOutlet=<T>(allowed:readonly GuideAction<T>[])=>actionOutlet(GUIDE_ACTIONS,allowed);

export type GuideEntry = {id:string;title:string;onPick():void};
export type Preferences = {hidden:string[];order:string[]};
export const preferenceKey="chatcoder.rightGuide.v1";
const allowed=new Set(["task-summary","browser","terminal","workflow","side","git"]);
export function readPreferences(value:string|null):Preferences{
  function clean(raw:unknown):string[]{
    return Array.isArray(raw)?[...new Set(raw.filter(x=>typeof x==="string"&&allowed.has(x)))]:[];
  }
  try{
    const obj=value&&value.length<4096?JSON.parse(value):null;
    return {hidden:clean(obj?.hidden),order:clean(obj?.order)};
  }catch{return {hidden:[],order:[]};}
}
export function visibleGuide<T extends GuideEntry>(items:readonly T[],prefs:Preferences):T[]{
  const sorted=items.filter(x=>allowed.has(x.id)&&!prefs.hidden.includes(x.id));
  const rank=(id:string)=>prefs.order.includes(id)?prefs.order.indexOf(id):Number.MAX_SAFE_INTEGER;
  sorted.sort((a,b)=>rank(a.id)-rank(b.id));
  // 固定入口（尤其文件）不能被存储值隐藏。只在可移动项所在的位置填入排序结果。
  let i=0;
  return items.filter(x=>!allowed.has(x.id)||!prefs.hidden.includes(x.id)).map(x=>allowed.has(x.id)?sorted[i++]:x);
}

export function reorderGuide(items:readonly GuideEntry[],prefs:Preferences,id:string,amount:number):Preferences{
  const order=visibleGuide(items,prefs).map(i=>i.id).filter(id=>allowed.has(id));
  const i=order.indexOf(id);
  if(i<0||Math.abs(amount)!==1||!order[i+amount])return prefs;
  [order[i],order[i+amount]]=[order[i+amount],order[i]];
  return {...prefs,order};
}

export function guideProps(current:()=>readonly GuideEntry[],prefs:Preferences,
  change:(prefs:Preferences,id:string)=>void,dismiss:()=>void,live:()=>boolean):GuideProps{
  const idFor=(id:string)=>id+":builtin";
  const entries=Object.freeze(current().filter(x=>allowed.has(x.id))
    .map(x=>Object.freeze({id:idFor(x.id),label:x.title,pinned:!prefs.hidden.includes(x.id)})));
  // 回调不是永久能力：关闭、切会话、卸载、删除入口后，不可再打开旧工具。
  const lookup=(id:string)=>live()&&entries.some(row=>row.id===id)?current().find(x=>idFor(x.id)===id):undefined;
  return Object.freeze({
    entries,
    onOpen(id:string){
      const item=lookup(id);
      if(!item)return;
      dismiss();item.onPick();
    },
    onPinnedChange(id:string,pinned:boolean){
      const item=lookup(id);
      if(!item||typeof pinned!=="boolean"||pinned===!prefs.hidden.includes(item.id))return;
      const hidden=pinned?prefs.hidden.filter(k=>k!==item.id):[...prefs.hidden,item.id];
      change({...prefs,hidden},item.id);
    },
    onDismiss(){if(live())dismiss();},
  });
}
