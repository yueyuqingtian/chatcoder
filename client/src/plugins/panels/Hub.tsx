import { h, type VNode } from "vue";
import { type RefObject, type KeyboardEvent } from "react";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { launch,tabs,type TabBar,type Launcher } from "../../../../frontend/src/panels/Hub";
import { AddMenu, TabMenu, AppRows, type AppListing, type TabChooser, type ToolChooser } from "../../../../frontend/src/panels/ToolMenu";
import { createViews } from "../viewSlots";
import { Guide } from "../../../../frontend/src/panels/Guide";

const views=createViews("workbench.panel-navigation",{tabs,launch,add:AddMenu,choose:TabMenu,apps:AppRows});
if(import.meta.hot)import.meta.hot.dispose(views.dispose);

function render(draw:()=>VNode|VNode[]){
  return <NaiveHost className="wb-panel-region" node={h(WorkbenchTheme,null,{default:draw})}/>;
}
export function PanelTabs(props:TabBar){
  const draw=views.useView("tabs");
  return render(()=>draw(props));
}
export function PanelLaunch(props:Launcher){
  const draw=views.useView("launch");
  return render(()=>h(Guide,{launcher:props,draw}));
}
export function PanelApps(props:AppListing){
  const draw=views.useView("apps");
  return render(()=>h(draw,{model:props}));
}
export function PanelAddMenu(props:ToolChooser){
  const draw=views.useView("add");
  return render(()=>h(draw,{model:props}));
}
export function PanelTabMenu(props:TabChooser){
  const draw=views.useView("choose");
  return render(()=>h(draw,{model:props}));
}

/** 沿用共享 Popover 的层级、遮挡与 Escape 仲裁。只在当前菜单内处理导航/回焦。 */
export function menuAnchor(ref:RefObject<HTMLButtonElement>,active:boolean,setOpen:(open:boolean)=>void){
  const origin=()=>ref.current;
  const dismiss=()=>{
    const button=ref.current;
    if(button?.closest(".rp-anchor")?.contains(document.activeElement))button.focus({preventScroll:true});
    setOpen(false);
  };
  function open(e:KeyboardEvent<HTMLButtonElement>){
    if(e.defaultPrevented||e.nativeEvent.isComposing||e.keyCode===229||e.altKey||e.ctrlKey||e.metaKey)return;
    if(e.key!=="ArrowDown"&&e.key!=="ArrowUp")return;
    e.preventDefault();
    const button=e.currentTarget,atEnd=e.key==="ArrowUp";
    if(!active){
      // 挂载由 Popover 延后一帧；提前找 DOM 会被 Vue 初始焦点覆盖。
      button.dataset.panelEdge=atEnd?"last":"first";
      button.click();
      return;
    }
    requestAnimationFrame(()=>{
      const anchor=button.closest(".rp-anchor");
      if(!button.isConnected||!anchor?.contains(document.activeElement))return;
      const items=anchor.querySelectorAll<HTMLElement>('.rp-menu:not([data-state="closed"]) button[role=menuitem]:not(:disabled)');
      const el=items[atEnd?items.length-1:0];
      el?.focus({preventScroll:true});el?.scrollIntoView({block:"nearest",inline:"nearest"});
    });
  }
  function pick(action:()=>void){
    return ()=>{
      const button=ref.current,bar=button?.closest(".rp-head");
      const source=button?.closest(".rp-anchor");
      action();
      requestAnimationFrame(()=>{
        if(!bar?.isConnected||bar.closest("[inert]"))return;
        const current=document.activeElement;
        if(current!==document.body&&!source?.contains(current))return;
        // 打开的工具可能自己选择文本框或聚焦编辑器，这时不覆盖它。
        const tab=bar.querySelector<HTMLElement>('[role="tab"][aria-selected=true]');
        (tab??button)?.focus({preventScroll:true});
      });
    };
  }
  return {menu:{active,dismiss,origin},pick,open};
}
