/** 会话历史、协作历史与宿主窗口能力留在本地。Vue 只获取状态和受限的按钮回调。 */
import type { ComponentProps } from "react";
import { h } from "vue";
import type { WindowNavCluster as LegacyNavigation } from "../components/WindowNavCluster";
import type { WindowControls as LegacyControls } from "../components/WindowControls";
import { DADA_BODY, DADA_EYE } from "../components/mascot/Dada";
import { LOGO_BLUE, LOGO_BLUE_LIGHT } from "../components/AppLogo";
import { useChatStore } from "../store/chat";
import { usePanelStore } from "../store/panel";
import { sessionKey, useBrowserStore } from "../store/browser";
import { useI18n } from "../store/i18n";
import { useBot } from "../components/collaboration/store";
import { NaiveHost } from "../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../frontend/src/theme";
import { NavigationBar,windowButtons,type Controls,type Navigation } from "../../../frontend/src/plugins/windowChrome";
import { useResizeController, type ResizeHandle as LegacyHandle } from "../components/ResizeHandle";
import { PanelDivider, type DividerModel } from "../../../frontend/src/plugins/panelDivider";
import { createViews } from "./viewSlots";

const views=createViews("workbench.window-chrome",{navigation:NavigationBar,controls:windowButtons,divider:PanelDivider});
if(import.meta.hot)import.meta.hot.dispose(views.dispose);

export function WindowNavCluster(props:ComponentProps<typeof LegacyNavigation>){
  const Nav=views.useView("navigation");
  const {t,language}=useI18n();
  const en=language==="en";
  const team=useBot(s=>s.enabled);
  const botIndex=useBot(s=>s.index),botLength=useBot(s=>s.history.length);
  const index=useChatStore(s=>s.sessionHistIdx),count=useChatStore(s=>s.sessionHist.length);
  const back=props.onBackFromSettings;
  const canBack=team?botIndex>0:index>0;
  const canForward=team?botIndex<botLength-1:index>=0&&index<count-1;
  const move=(step:-1|1)=>{
    if(useBot.getState().enabled!==team)return;
    if(team)useBot.getState().step(step);
    else useChatStore.getState().histGo(step);
    props.onSessionFocus();
  };
  const model:Navigation={
    collapsed:props.collapsed,
    toggle:{label:t(props.collapsed?"sidebar.expand_tip":"sidebar.collapse_tip"),invoke:props.onToggle},
    back:{label:back?(en?"Leave settings":"退出设置"):t("sidebar.history_back"),invoke:back??(canBack?()=>move(-1):undefined)},
    forward:{label:t("sidebar.history_forward"),invoke:canForward?()=>move(1):undefined},
    mode:{
      team,label:en?"Switch work mode":"切换工作模式",
      regular:en?["Chat","Subagents"]:["常规","模型与子代理"],
      collaboration:en?["Team","Multi-agent"]:["协作","多端单聊或接力"],
      select:props.onMode,
    },
    brand:{body:DADA_BODY,eye:DADA_EYE,light:LOGO_BLUE_LIGHT,blue:LOGO_BLUE},
  };
  return <NaiveHost className="wb-pass" node={h(WorkbenchTheme,null,{default:()=>h(Nav,{model})})}/>;
}

export function Divider(props:ComponentProps<typeof LegacyHandle>){
  const Grip=views.useView("divider");
  const english=useI18n().language==="en";
  const drag=useResizeController(props,true);
  const model:DividerModel={
    english,side:props.side,width:props.baseWidth,minimum:props.minWidth,maximum:props.savedMax,
    disabled:!!props.disabled,adjust:drag.handleKey,hover:drag.hover,start:drag.startPointer,
    link:el=>{drag.handleRef.current=el;},
  };
  return <NaiveHost className="wb-pass" node={h(Grip,{model})}/>;
}

export function WindowControls(props:ComponentProps<typeof LegacyControls>){
  const draw=views.useView("controls");
  const {t,language}=useI18n();
  const id=useChatStore(s=>s.currentSessionId);
  const busy=useBrowserStore(s=>s.sessions[sessionKey(id)]?.agent.phase==="working");
  const toggle=usePanelStore(s=>s.toggleFullscreen);
  const host=window.chatcoderAPI;
  const shown=props.panelShown,available=props.panelAvailable,full=props.fullscreen;
  const model:Controls={
    shown,available,full,busy,
    panel:{label:!shown&&busy?(language==="en"?"Browser active, show panel":"AI 正在操作浏览器，展开面板查看"):
      t(shown?"titlebar.panel_collapse":"titlebar.panel_expand"),invoke:available?props.onTogglePanel:undefined},
    fullscreen:{label:t(full?"rp.scale":"rp.fullscreen"),invoke:shown?toggle:undefined},
    minimize:{label:t("titlebar.min"),invoke:host?.minimizeWindow?()=>host.minimizeWindow?.():undefined},
    maximize:{label:t("titlebar.max"),invoke:host?.toggleMaximize?()=>host.toggleMaximize?.():undefined},
    close:{label:t("titlebar.close"),invoke:host?.closeWindow?()=>host.closeWindow?.():undefined},
  };
  return <NaiveHost className="wb-pass" node={h(WorkbenchTheme,null,{default:()=>draw(model)})}/>;
}
