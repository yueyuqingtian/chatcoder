import { h,type VNodeChild } from "vue";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { bookmarks,navigation,tabs,tools,type TabView } from "../../../../frontend/src/panels/Browser";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { PointMenuPort } from "../PointMenuPort";
import { BrowserPanel as BrowserHost,type BrowserViews } from "../../components/panel/BrowserPanel";
import { hostOf,type BrowserPanelInput } from "../../components/panel/BrowserPanel.shared";
import { isBrowserHttpUrl } from "../../components/panel/browserLibrary";

function region(create:()=>VNodeChild){
  return <NaiveHost className="wb-browser-region" node={h(WorkbenchTheme,null,{default:create})}/>;
}

/** 导航、标签与书签只收到显示信息和固定操作；账号、Cookie、登录提示、地址输入及 webview 仍由原宿主受控。 */
const views:BrowserViews={
  pointMenu: PointMenuPort,
  tabs(c){
    const s=c.fromCapture.fromFrame,sid=s.activeSessionId;
    const list:TabView[]=c.displayTabs.map(t=>({
      key:t.id,label:t.title||(t.url?hostOf(t.url)||"网页":"新标签页"),active:t.id===s.activeTabId,
      pinned:t.pinned,ai:t.owner==="ai",working:s.agent.phase==="working"&&s.agent.tabId===t.id,
      loading:t.loading,favicon:t.favicon,
      focus:()=>s.setActiveTab(sid,t.id),close:()=>s.closeTab(sid,t.id),togglePin:()=>s.updateTab(sid,t.id,{pinned:!t.pinned}),
      menu:(x,y)=>s.setTabMenu({x,y,tabId:t.id}),
    }));
    return region(()=>tabs(list,()=>{s.newTab(sid);s.updateSessionState(sid,{tabView:"preview"});},
      ()=>s.restoreClosedTab(sid),!!s.browserState.closedTabs.length));
  },
  navigation(c){
    const s=c.fromCapture.fromFrame,sid=s.activeSessionId,id=s.activeTabId,mark=c.fromCapture.markUser;
    return region(()=>navigation({
      back:!!s.activeTab?.canGoBack,forward:!!s.activeTab?.canGoForward,loading:!!c.loading,
      addressed:!!s.activeTab?.url,home:!!s.activeIsBlank,
      previous:()=>{mark();s.goBack(sid,id);},next:()=>{mark();s.goForward(sid,id);},
      reload:()=>{mark();s.reload(sid,id);},start:()=>s.goHome(sid,id),stop:()=>s.stop(sid,id),
    }));
  },
  tools(c){
    const a=c.fromCapture,s=a.fromFrame;
    return region(()=>tools({
      selecting:s.selecting,attach:!!s.canAttach,desktop:!!s.isElectron,capture:s.capturing,addressed:!!s.activeTab?.url,
      fresh:!!s.newDownload,toggle:a.toggleSelect,viewport:()=>a.startCapture(),all:()=>a.startCapture(true),
      region:()=>a.startCapture(false,true),composer:a.handleCaptureToComposer,analyse:()=>c.addPageContext(false),
      diagnose:()=>c.addPageContext(true),downloads:()=>c.openManager("downloads"),
      multi:()=>{s.setMultiSelect(true);s.setElementBatch([]);s.setAnnotState(null);
        s.updateSessionState(s.activeSessionId,{tabView:"preview",selecting:true});},
    }));
  },
  bookmarks(c){
    const s=c.fromCapture.fromFrame;
    return region(()=>bookmarks(
      c.directBookmarks.map(item=>({id:item.id,name:item.title,open:()=>c.submitUrl(item.url),
        icon:item.favicon_url&&isBrowserHttpUrl(item.favicon_url)?item.favicon_url:undefined,
        context:(x,y)=>s.setBookmarkMenu({x,y,item})})),
      Array.from(c.bookmarkFolders,([name,items])=>[name,items.map(item=>({name:item.title,open:()=>c.submitUrl(item.url)}))]),
      ()=>c.openManager("bookmarks"),
    ));
  },
};
export function BrowserPanel(props:BrowserPanelInput){
  return <BrowserHost {...props} views={views}/>;
}
