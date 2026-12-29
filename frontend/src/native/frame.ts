import {computed,nextTick,onBeforeUnmount,ref,useTemplateRef,watch,watchEffect} from "vue";
import {drawerEscape,focusNavigation} from "../core/drawerFocus";
import type {Controls,Navigation} from "../plugins/windowChrome";
import {useRuntime} from "../app/runtime";
import {useWorkspaceActions} from "./workspaceActions";
import {motion} from "../core-plugins/motion";
import {perfAllocator} from "../core-plugins/perfAllocator";
import {frames} from "../core-plugins/scheduler";
import {getWindowControlsPort} from "../ports/hostPort";
import {useNativeHost} from "./host";
import {usePaneLayout} from "./layout";
import {openSavedHistoryThroughTitle} from "../native-inspector/savedHistoryDiff";
import {space} from "../native-inspector/link";
import {aiBrowserPending} from "./browserHost";
import {browserState,sessionKey} from "../../../client/src/store/browser.vanilla";

export function useFrame(sessionActionsAllowed:()=>boolean=()=>true){
    const host=useNativeHost();
    const {scope:s,drawer,conversation:c}=host;
    const {layout,hidden,toggle,divider,shown,inspectorFits}=usePaneLayout(host);
    const actions=useWorkspaceActions(s,toggle,()=>!s.full&&!layout.value.toolDrawer);
    const leave=()=>s.route==="settings"?s.leaveSettings():s.navigate("workspace");
    const lastPanel=ref("");
    watch(()=>s.panel,key=>{if(key)lastPanel.value=key;},{flush:"sync"});
    // 面板收起时 AI 仍可能在后台操作浏览器：右上角开关要给出状态点与提示（对齐旧版 WindowControls）。
    const aiBrowserBusy=ref(false);
    const syncBrowserBusy=()=>{
      const key=sessionKey(s.sessionId??("project-"+(s.projectId??"local")));
      aiBrowserBusy.value=browserState.getState().sessions[key]?.agent.phase==="working";
    };
    watchEffect(syncBrowserBusy);
    onBeforeUnmount(browserState.subscribe(syncBrowserBusy));
    /** 用户主动展开时必须停在 AI 正在用的浏览器页签，而不是上一次的工具面板。 */
    const expandPanel=()=>{
      const want=aiBrowserPending.value;
      if(want&&want===space(s)){aiBrowserPending.value="";return "browser";}
      return lastPanel.value||"hub";
    };
    const runtime=useRuntime();
    watch(()=>[s.projectId,s.sessionId,s.route==="settings"?"settings:"+s.settingsTab:s.route] as const,([project,session,route])=>{
      runtime.select(String(project??"none"),String(session??"new"),route);
    },{immediate:true,flush:"sync"});
    const left=useTemplateRef<HTMLElement>("left");
    const right=useTemplateRef<HTMLElement>("right");
    const main=useTemplateRef<HTMLElement>("main");
    let saved:HTMLElement|null=null;
    let inspectorTitleTrigger:HTMLButtonElement|null=null;
    let fromSettings:HTMLElement|null=null;
    let returnEpoch=0;
    watch(()=>s.route,(now,previous)=>{
      const stamp=++returnEpoch;
      if(now==="settings"){
        const el=document.activeElement;
        fromSettings=el instanceof HTMLElement&&el!==document.body?el:null;
        return;
      }
      if(previous!=="settings")return;
      const original=fromSettings;
      fromSettings=null;
      if(now!=="home"&&now!=="chat")return;
      // 设置会卸载原侧栏和编辑器。先尝试原触发器，再还焦新挂的主编辑器，不覆盖用户刚选的新目标。
      void nextTick(()=>requestAnimationFrame(()=>{
        if(stamp!==returnEpoch||s.route!==now||s.commands||drawer.value||!main.value?.isConnected||
          document.querySelector('.n-modal,[aria-modal="true"]'))return;
        const active=document.activeElement;
        if(active&&active!==document.body&&active!==main.value&&active!==original)return;
        if(original?.isConnected&&!original.closest("[inert]")&&original.getClientRects().length){
          original.focus({preventScroll:true});
          if(document.activeElement===original)return;
        }
        const target=main.value.querySelector<HTMLTextAreaElement>(".native-composer textarea");
        if(!target?.closest("[inert]"))(target??main.value).focus({preventScroll:true});
      }));
    },{flush:"sync"});
    watch(()=>drawer.value?"left":layout.value.toolDrawer||s.full?"right":"",(now,was)=>{
      if(!was)saved=document.activeElement instanceof HTMLElement?document.activeElement:null;
      const titleTrigger=inspectorTitleTrigger;
      inspectorTitleTrigger=null;
      void nextTick(()=>{
        if(now==="left"&&left.value)focusNavigation(left.value);
        else if(now==="right"){
          // 从标题栏进旧式窄窗全屏时，保留当前开关焦点；下一次 Enter 可直接关闭。
          if(titleTrigger&&document.activeElement===titleTrigger&&!titleTrigger.closest("[inert]"))return;
          right.value?.focus({preventScroll:true});
        }
        else if(saved?.isConnected&&!saved.closest("[inert]"))saved.focus({preventScroll:true});
        else main.value?.focus({preventScroll:true});
      });
    });
    // 在对话框先消费 Escape 并卸载之前，记录同一事件的路由归属。不要阻止原弹层响应。
    const overlayKeys=new WeakSet<KeyboardEvent>();
    function owner(e:KeyboardEvent){
      if(e.key!=="Escape"&&!(e.ctrlKey||e.metaKey))return;
      if(e.key!=="Escape"&&!/^[nkbjo]$/i.test(e.key))return;
      const selector='[data-turn-menu],.n-modal,[role="dialog"],[aria-modal="true"]'+
        (e.key==="Escape"||/^[bjo]$/i.test(e.key)?',.n-base-select-menu,.n-dropdown-menu,.n-popconfirm':"");
      for(const el of document.querySelectorAll<HTMLElement>(selector)){
        if(el.matches('[data-mini-pinned="true"]')&&!el.contains(document.activeElement))continue;
        if(!el.closest('[inert],[hidden],[aria-hidden="true"]')&&el.getClientRects().length&&
          getComputedStyle(el).visibility==="visible"){overlayKeys.add(e);return;}
      }
    }
    function key(e:KeyboardEvent){
      if(e.defaultPrevented||e.isComposing||e.keyCode===229||c.undo.value||overlayKeys.has(e))return;
      if(e.target instanceof Element&&e.target.closest('.xterm,.monaco-editor,[role="dialog"]'))return;
      if((e.ctrlKey||e.metaKey)&&!e.altKey&&!e.shiftKey){
        // plan-20261217-frontcore：复用可见按钮的开关，避免在遮挡层、编辑器或页面态误起终端。
        const action=e.key.toLowerCase();
        if(action==="o"&&!s.commands){
          e.preventDefault();if(!e.repeat)void actions.workspace();
        }
        if(action==="b"&&!s.commands){
          e.preventDefault();
          if(!e.repeat){
            if(s.full)s.setFull(false);
            if(!layout.value.toolDrawer)toggle();
          }
        }
        if(action==="j"&&!s.commands&&s.route==="chat"&&s.sessionId!=null&&s.projectId!=null){
          e.preventDefault();if(!e.repeat&&sessionActionsAllowed())actions.terminal(false);
        }
        if (s.route === "collaboration" && !s.commands && (action === "k" || action === "n")) {
          e.preventDefault();
          if (!e.repeat) document.querySelector<HTMLButtonElement>(action==="k" ? '[data-room-action="search"]' : '[data-room-action="new"]')?.click();
          return;
        }
        if(action==="k"){e.preventDefault();if(!e.repeat)s.openCommands(!s.commands);}
        if(e.key.toLowerCase()==="n"&&!s.commands){e.preventDefault();s.newChat();}
      }else if(drawerEscape(e)&&!s.commands){
        if(drawer.value)drawer.value=false;
        else if(s.full)s.setFull(false);
        else if(layout.value.toolDrawer)s.openPanel("");
        else if(!["home","chat","settings"].includes(s.route))leave();
      }
    }
    motion.setInteractHandler(active=>frames.interact(active));
    const detachWindowMotion=motion.attachWindowMotion();
    const detachLongTasks=perfAllocator.observeLongTasks();
    const onFocus=()=>perfAllocator.setWindowFocused(true);
    const onBlur=()=>perfAllocator.setWindowFocused(false);
    perfAllocator.setWindowFocused(document.hasFocus());
    window.addEventListener("focus",onFocus);
    window.addEventListener("blur",onBlur);
    window.addEventListener("keydown",owner,true);
    window.addEventListener("keydown",key);
    onBeforeUnmount(()=>{
      detachWindowMotion();
      detachLongTasks();
      window.removeEventListener("focus",onFocus);
      window.removeEventListener("blur",onBlur);
      motion.setInteractHandler(undefined);
      frames.interact(false);
      window.removeEventListener("keydown",owner,true);window.removeEventListener("keydown",key);
    });
    function toggleInspector(event?:MouseEvent){
      if(!sessionActionsAllowed())return;
      // 标题栏在全屏时是收起，不是切回窄小停靠。退出全屏按钮仍承担回普通布局。
      if(s.full){s.openPanel("");return;}
      if(s.route==="chat"&&!inspectorFits.value){
        if(!s.panel)s.openPanel(expandPanel());
        const active=document.activeElement;
        if(active instanceof HTMLButtonElement&&active.closest(".wc-slot-panel")){
          inspectorTitleTrigger=active;
        }
        openSavedHistoryThroughTitle(s,event,()=>s.setFull(true));
        const trigger=inspectorTitleTrigger;
        if(trigger)void nextTick(()=>{if(inspectorTitleTrigger===trigger)inspectorTitleTrigger=null;});
        return;
      }
      s.openPanel(s.panel?"":expandPanel());
    }
    const controls=computed(()=>{
      const en=s.language==="en",team=s.route==="collaboration",shell=getWindowControlsPort();
      const settings=s.route==="settings",back=!["home","chat"].includes(s.route);
      const nav:Navigation={
        collapsed:hidden.value,
        toggle:{label:s.t(hidden.value?"sidebar.expand_tip":"sidebar.collapse_tip"),invoke:toggle},
        back:{label:settings?(en?"Leave settings":"退出设置"):s.t("sidebar.history_back"),
          invoke:back?leave:host.cursor.value>0?()=>host.move(-1):undefined},
        forward:{label:s.t("sidebar.history_forward"),invoke:host.canForward()?()=>host.move(1):undefined},
        mode:{team,label:en?"Switch work mode":"切换工作模式",regular:en?["Chat","Subagents"]:["常规","模型与子代理"],
          collaboration:en?["Team","Multi-agent"]:["协作","多端单聊或接力"],
          select:enabled=>s.navigate(enabled?"collaboration":"workspace")},
        brand:{body:"M60 20 C87 20 105 40 106 66 C107 93 88 110 60 110 C32 110 13 93 14 66 C15 40 33 20 60 20 Z",
          eye:"#1B1A24",light:"#7C9BF0",blue:"#5B7BE0"},
      };
      const available=(s.route==="home"||s.route==="chat")&&sessionActionsAllowed(),panelShown=shown.value;
      const aiBusy=!panelShown&&aiBrowserBusy.value;
      const windows:Controls={
        shown:panelShown,available,full:s.full,busy:aiBrowserBusy.value,
        panel:{label:aiBusy?(en?"AI is operating the browser · expand to view":"AI 正在操作浏览器，展开面板查看")
            :s.t(panelShown?"titlebar.panel_collapse":"titlebar.panel_expand"),
          invoke:available?toggleInspector:undefined,nativeActivate:available?toggleInspector:undefined},
        fullscreen:{label:s.t(s.full?"rp.scale":"rp.fullscreen"),invoke:panelShown&&available?()=>s.setFull(!s.full):undefined},
        minimize:{label:s.t("titlebar.min"),invoke:shell.minimize},
        maximize:{label:s.t("titlebar.max"),invoke:shell.toggleMaximize},
        close:{label:s.t("titlebar.close"),invoke:shell.close},
      };
      return {nav,windows};
    });
    const lw=computed(()=>hidden.value?"0px":layout.value.left+"px");
    const rw=computed(()=>shown.value?s.full?"auto":layout.value.right+"px":"0px");
    return {s,host,c,drawer,hidden,layout,divider,controls,actions,lastPanel,shown,lw,rw};
}
