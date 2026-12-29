import { useLayoutEffect, useRef, type RefObject } from "react";
import { drawerEscape, focusNavigation } from "../../../frontend/src/core/drawerFocus";

/** plan-20261216-split-ink：回退壳没有 Vue 挂载目标，只在无法并列时绑定抽屉。
 * 窄窗不改侧栏偏好；回到同一页才恢复打开前的焦点。 */
export function useLegacyDrawer(compact:boolean, open:boolean, page:string,
  leftRef:RefObject<HTMLElement|null>, mainRef:RefObject<HTMLElement|null>, setOpen:(show:boolean)=>void) {
  const prior = useRef<{page:string; element:HTMLElement|null}|null>(null);
  useLayoutEffect(()=>{
    if(!compact && !prior.current) return;
    const left=leftRef.current, main=mainRef.current, center=main?.parentElement;
    if(!left || !main || !center) return;
    const active=document.activeElement;
    const within=!!active && left.contains(active);
    const owner=prior.current;
    left.inert=compact && !open;
    center.inert=open;
    if(open){
      if(!owner){
        prior.current={page,element:active instanceof HTMLElement ? active : null};
        focusNavigation(left);
      }
    } else {
      prior.current=null;
      // 窗口变宽后导航重新常驻，不要把已在可见导航上的焦点移走。
      if(compact && (within || (owner && (!active || active===document.body)))){
        const target=owner?.page===page ? owner.element : null;
        if(target?.isConnected && !target.closest("[inert],[hidden]") && target.getClientRects().length)
          target.focus({preventScroll:true});
        if(!target || document.activeElement!==target) main.focus({preventScroll:true});
      }
    }
    function escape(event:KeyboardEvent) { if(drawerEscape(event)) setOpen(false); }
    if(open) window.addEventListener("keydown",escape);
    return ()=>{
      left.inert=false;
      center.inert=false;
      if(open) window.removeEventListener("keydown",escape);
    };
  },[compact,open,page,leftRef,mainRef,setOpen]);
}
