import { createViews } from "./viewSlots";
import { useId,type KeyboardEvent } from "react";
import { h,type VNodeChild } from "vue";
import { NaiveHost } from "../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../frontend/src/theme";
import { modes,opener,type Kind,type Option } from "../../../frontend/src/composer-menus/Modes";
import { Extensions,type ExtensionView } from "../../../frontend/src/composer-menus/Extensions";

const views = createViews("workbench.composer-mode-options", { modes, opener, Extensions });
if (import.meta.hot) import.meta.hot.dispose(views.dispose);

function view(draw:()=>VNodeChild){
  return <NaiveHost className="wb-menu-slot" node={h(WorkbenchTheme,null,{default:draw})}/>;
}
export function ModeChoices({label,rows,active,leave}:{label:string;rows:Option[];active:string;leave?:()=>void}){
  const Draw = views.useView("modes");
  return view(()=>Draw(label,rows,active,leave));
}
export function ExtensionOpener(props:{
  kind:Kind;title:string;count:number;open:boolean;toggle(el:HTMLButtonElement,force:boolean):void;
}){
  const Draw = views.useView("opener");
  return view(()=>Draw(props.kind,props.title,props.count,props.open,props.toggle));
}
export function ExtensionOptions(props:Omit<ExtensionView,"id">){
  const id=useId();
  const Draw = views.useView("Extensions");
  return view(()=>h(Draw,{view:{...props,id}}));
}
export const oldMenus=()=>new URLSearchParams(location.search).get("legacy")==="1";
export function arrowMenu(e:KeyboardEvent<HTMLDivElement>){
  if(e.defaultPrevented||e.nativeEvent.isComposing||e.keyCode===229||!(e.target instanceof Element))return;
  if(e.target.closest('[role="dialog"]')?.classList.contains("cc-ext-pop"))return;
  const rows=Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"],[role="menuitem"]'));
  if(!rows.length)return;
  const i=rows.indexOf(document.activeElement as HTMLButtonElement),n=rows.length;
  const next=e.key==="Home"?0:e.key==="End"?n-1:e.key==="ArrowDown"?(i+1)%n:
    e.key==="ArrowUp"?(i<0?n-1:(i+n-1)%n):-1;
  if(next<0)return;
  e.preventDefault();e.stopPropagation();rows[next].focus();
}
