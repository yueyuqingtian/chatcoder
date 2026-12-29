/** 可定制的导航入口。新任务、插件为常驻；允许取消固定的工具仍可从更多菜单打开。 */
import { actionOutlet, providers, type PinnedAction } from "./pinnedActions";

export const PANEL_ACTIONS="sidebar.panellist.actions";
export const PANEL_MODULE=providers[PANEL_ACTIONS];
export const panelPrefsKey="chatcoder.nav-pins.v1";
export type PanelAction<T> = PinnedAction<typeof PANEL_ACTIONS,T>;
export const panelOutlet=<T>(items:readonly PanelAction<T>[])=>actionOutlet(PANEL_ACTIONS,items);
export interface PanelProps {
  readonly entries:readonly {readonly id:string; readonly label:string; readonly pinned:boolean; readonly active?:boolean}[];
  readonly onOpen:(id:string)=>void;
  readonly onPinnedChange:(id:string,pinned:boolean)=>void;
  readonly onDismiss:()=>void;
}
type Entry={key:string;label:string;selected:boolean;run():void};
const configurable=new Set(["search","scheduled"]);
export function readNavPins(raw:string|null):string[]{
  try{
    const values:unknown=raw&&raw.length<512?JSON.parse(raw):null;
    return Array.isArray(values)?[...new Set<string>(values.filter(x=>typeof x==="string"&&configurable.has(x)))]:[];
  }catch{return [];}
}
export function navigationProps(current:()=>readonly Entry[],hidden:()=>readonly string[],
  change:(next:string[])=>void,close:()=>void,live:()=>boolean):PanelProps{
  const entries=Object.freeze(current().filter(x=>configurable.has(x.key))
    .map(x=>Object.freeze({id:x.key,label:x.label,pinned:!hidden().includes(x.key),active:x.selected})));
  const lookup=(id:string)=>live()&&entries.some(x=>x.id===id)?current().find(x=>x.key===id):undefined;
  return Object.freeze({
    entries,
    onOpen(id:string){
      const item=lookup(id);
      if(!item)return;
      close();
      item.run();
    },
    onPinnedChange(id:string,pinned:boolean){
      if(!lookup(id)||typeof pinned!=="boolean")return;
      const previous=hidden();
      if(pinned===!previous.includes(id))return;
      change(pinned?previous.filter(x=>x!==id):[...previous,id]);
    },
    onDismiss(){if(live())close();},
  });
}
