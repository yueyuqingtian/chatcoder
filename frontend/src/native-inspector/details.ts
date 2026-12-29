import {updaterState,UPDATE_CHANNEL_IDS} from "../../../client/src/store/updater.vanilla";
import {articlePlan} from "../../../client/src/plugins/articlePlans";
import {releaseUrl} from "../core/releaseProjection";
import type {AboutHost} from "../core/about";
import {getShellPort,getUpdatesPort} from "../ports/hostPort";
export const brand={
  body:"M60 20 C87 20 105 40 106 66 C107 93 88 110 60 110 C32 110 13 93 14 66 C15 40 33 20 60 20 Z",
  tuft:"M52 24 C49 17 51 11 56 11 C59 14 58 20 56 24 Z M60 23 C61 15 66 11 71 13 C71 18 66 22 62 25 Z",
  eye:"#1B1A24",light:"#7C9BF0",blue:"#5B7BE0",
};
const state=updaterState.getState;
const bridge:Omit<AboutHost, "rich">={
  ids:UPDATE_CHANNEL_IDS,subscribe:updaterState.subscribe,
  brand,
  async openRelease(href){
    const target=releaseUrl(href);
    const shell=getShellPort();
    if(!target||!shell.canOpenExternal)throw Error("没有可用的外部浏览器入口");
    return shell.openExternal(target);
  },
  article:text=>articlePlan(text,true)?.article??null,
  read(){
    const {status,appVersion,channels,autoDownload,releaseSource,releaseHistory}=state();
    return {appVersion,channels,autoDownload,releaseSource,releaseHistory,
      status:getUpdatesPort().hasCheckForUpdates?status:{state:"unsupported"}};
  },
  history:v=>state().loadReleaseHistory(v),auto:v=>state().setAutoDownload(v),
  measure:()=>state().measureChannels(),channel:id=>state().setChannel(id),
  check:()=>state().checkForUpdates(),download:()=>state().downloadUpdate(),cancel:()=>state().cancelDownload(),
  install:()=>state().installUpdate(),mirror:()=>state().switchToPrimary(),
};
export function makeAboutHost():AboutHost{
  state().init();
  return bridge;
}
