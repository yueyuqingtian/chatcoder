/** 只暴露更新生命周期与静态标记计划；交互 Markdown 由同一宿主上下文的门户渲染。 */
import { createPortal } from "react-dom";
import { useMemo, useState, type ReactPortal } from "react";
import { h } from "vue";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { LOGO_BLUE, LOGO_BLUE_LIGHT } from "../../components/AppLogo";
import { DADA_BODY, DADA_EYE, DADA_TUFT } from "../../components/mascot/Dada";
import { MarkdownContent } from "../../components/MarkdownContent";
import { articlePlan } from "../articlePlans";
import { UPDATE_CHANNEL_IDS,useUpdaterStore } from "../../store/updater";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { About } from "../../../../frontend/src/plugins/about";
import type { AboutHost } from "../../../../frontend/src/core/about";

const state=useUpdaterStore.getState;
const bridge:Omit<AboutHost, "rich">={
  ids:UPDATE_CHANNEL_IDS,subscribe:useUpdaterStore.subscribe,
  brand:{body:DADA_BODY,eye:DADA_EYE,tuft:DADA_TUFT,light:LOGO_BLUE_LIGHT,blue:LOGO_BLUE},
  article:text=>articlePlan(text,true)?.article??null,
  read(){
    const {status,appVersion,channels,autoDownload,releaseSource,releaseHistory}=state();
    return {appVersion,channels,autoDownload,releaseSource,releaseHistory,
      status:window.chatcoderAPI?.checkForUpdates?status:{state:"unsupported"}};
  },
  history:v=>state().loadReleaseHistory(v),auto:v=>state().setAutoDownload(v),
  measure:()=>state().measureChannels(),channel:id=>state().setChannel(id),
  check:()=>state().checkForUpdates(),download:()=>state().downloadUpdate(),cancel:()=>state().cancelDownload(),
  install:()=>state().installUpdate(),mirror:()=>state().switchToPrimary(),
};

export default function AboutPage(){
  const [panels, setPanels] = useState<ReactPortal[]>([]);
  const node=useMemo(()=>{
    let key=0;
    const host:AboutHost={
      ...bridge,
      rich(target, markdown){
        const port=createPortal(<MarkdownContent>{markdown}</MarkdownContent>,target,String(++key));
        setPanels(current=>[...current,port]);
        return ()=>setPanels(current=>current.filter(p=>p!==port));
      },
    };
    return h(WorkbenchTheme,null,{ default:()=>h(About,{host}) });
  },[]);
  return <><NaiveHost node={node}/>{panels}</>;
}
