import { nextTick, onBeforeUnmount, watch } from "vue";
import type { Bridge } from "./host";

type SavedFocus={element:HTMLElement|null;page:string};
function visible(node:Element|null):node is HTMLElement {
  return node instanceof HTMLElement && node.isConnected && !node.closest("[inert],[hidden]")
    && !node.matches(":disabled") && !!node.getClientRects().length
    && getComputedStyle(node).visibility==="visible";
}

/** 只消费尚未被输入法、输入框、下拉菜单、编辑器或对话框处理的 Escape。 */
export function drawerEscape(event:KeyboardEvent){
  return event.key==="Escape" && !event.isComposing && event.keyCode!==229 && !event.defaultPrevented
    && event.target instanceof Element
    && !event.target.closest('input,textarea,[contenteditable="true"],[contenteditable=""],[role="dialog"],[role="menu"],[role="listbox"],[aria-expanded="true"][role="combobox"],.monaco-editor,.xterm');
}

export function focusNavigation(left:HTMLElement){
  const selectors=[".wb-settings-search input",".settings-sidebar input","[data-nav][aria-current=page]",
    "button[data-nav]","button.sb-nav-item:not(:disabled)","button:not(:disabled)"];
  for(const selector of selectors){
    const el=left.querySelector(selector);
    if(visible(el)){
      el.focus({preventScroll:true});
      return;
    }
  }
  left.focus({preventScroll:true});
}

/**
 * 只跟踪导航和工具抽屉的显隐。在 Vue 应用 inert 之前记住发起控件；
 * 展开时落到设置检索或主导航，关闭后只回到同一页的原控件。
 * 不捕获 Tab，不禁用标题栏的窗口控件，焦点已被弹层或用户接管时不抢回。
 */
export function useDrawerFocus(root:HTMLElement,bridge:Bridge){
  let owner:SavedFocus|undefined;
  let ticket=0;
  watch(bridge.frame,(frame,previous)=>{
    if(!frame)return;
    const wasActive=document.activeElement;
    const dockHidden=previous&&!previous.hidden&&frame.hidden&&!frame.full
      &&wasActive&&bridge.snapshot().left?.contains(wasActive);
    // 展开侧栏跨入窄屏时，drawer 的值可能始终为 false，但左栏已经变 inert。
    const sheet=frame.layout.toolDrawer;
    if(frame.drawer===!!previous?.drawer&&sheet===!!previous?.layout.toolDrawer&&!dockHidden)return;
    const cycle=++ticket;
    const before=owner;
    owner=frame.drawer || sheet ? {
      page:frame.pageKey,
      element:wasActive instanceof HTMLElement&&root.contains(wasActive)?wasActive:null,
    }:undefined;
    void nextTick(()=>{
      const current=bridge.frame.value;
      if(ticket!==cycle||!root.isConnected||current?.drawer!==frame.drawer||current.layout.toolDrawer!==sheet)return;
      const left=bridge.snapshot().left;
      const active=document.activeElement;
      if(active&&active!==document.body&&active!==wasActive&&visible(active))return;
      if(sheet){
        const tool=bridge.snapshot().right;
        if(!tool||!tool.classList.contains("wb-inspector-drawer"))return;
        if(active&&active!==document.body&&(!root.contains(active)||tool.contains(active)))return;
        // 不跨越门户抢焦点；工具尚在按需加载时，容器本身也是键盘落点。
        for(const selector of ['[role="tab"][aria-selected="true"]',".rp-launch-tile","button:not(:disabled)"]){
          const el=tool.querySelector(selector);
          if(visible(el)){
            el.focus({preventScroll:true});
            return;
          }
        }
        tool.focus({preventScroll:true});
        return;
      }
      if(frame.drawer){
        if(!left?.classList.contains("wb-drawer"))return;
        if(active&&active!==document.body&&!root.contains(active))return;
        focusNavigation(left);
        return;
      }
      if(!frame.layout.navDrawer&&visible(active)&&left?.contains(active))return;
      if(frame.full||active&&active!==document.body&&!left?.contains(active)&&visible(active))return;
      if(before&&before.page===current.pageKey&&visible(before.element)){
        before.element.focus({preventScroll:true});
        if(document.activeElement===before.element)return;
      }
      // 切换目的页、旧页已销毁或从 body 打开时，让下一次 Tab 从新页面开始。
      const region=root.querySelector(".app-center > main.app-main");
      if(visible(region))region.focus({preventScroll:true});
    });
  },{flush:"pre"});
  onBeforeUnmount(()=>{ticket++;owner=undefined;});
}
