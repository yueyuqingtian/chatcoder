import { frames } from "../core-plugins/scheduler";
import { computed,ref,shallowRef,onMounted,onBeforeUnmount,watch } from "vue";
import { layoutSnapshot,paneLimits,solveLayout,widthSource,sameLayout,type LayoutSnapshot } from "../core/layout";
import type { DividerModel } from "../plugins/panelDivider";
import { stored,persist,type NativeHost } from "./host";

// 根据现有壳的真实 CSS 部件取横向开销，不改共用停靠阈值或中央的最小正文宽。
function dockExpenses(root:HTMLElement|null){
  const region=root?.querySelector<HTMLElement>('.wb-shell[data-native-shell="vue"] > .app-right');
  const content=region?.querySelector<HTMLElement>(":scope > .app-center");
  const handle=region?.querySelector<HTMLElement>(":scope > .wb-rightGrip .resize-handle-right");
  if(!region||!content||!handle)return null;
  const shell=getComputedStyle(region),center=getComputedStyle(content),grip=getComputedStyle(handle);
  const px=(value:string)=>value.trim().endsWith("px")?Number(value.trim().slice(0,-2)):NaN;
  // shell.css 使用同一 --shell-gap 给右卡左外边和用户收起左栏时的留白。
  const gap=px(shell.getPropertyValue("--shell-gap")),inset=px(shell.paddingRight);
  const floor=px(center.getPropertyValue("--main-min-w"));
  const frame=px(center.borderLeftWidth)+px(center.borderRightWidth)+px(center.paddingLeft)+px(center.paddingRight);
  const between=gap+px(grip.width)+px(grip.marginLeft)+px(grip.marginRight);
  if(![gap,inset,floor,frame,between].every(v=>Number.isFinite(v)&&v>=0))return null;
  // shell.css 的 max-width 还要求正文最低尺寸 + shell-gap，取两种约束中的较严者。
  return {fixed:Math.max(floor,paneLimits.main)+Math.max(frame+between,gap)+inset,folded:gap};
}

export function usePaneLayout(host:NativeHost){
  const {scope,drawer}=host;
  // 设置需要目录。临时展开不覆盖工作区已经保存的折叠偏好；窄窗仍走原来的抽屉。
  const localHidden=ref(false);
  watch(()=>scope.route,route=>{if(route==="settings")localHidden.value=false;});
  const sidebarHidden=computed({
    get:()=>scope.route==="settings"?localHidden.value:host.sidebarHidden.value,
    set:(next:boolean)=>{if(scope.route==="settings")localHidden.value=next;else host.sidebarHidden.value=next;},
  });
  const root=document.getElementById("root");
  const source=widthSource(root,undefined,{precise:true});
  const measured=ref(source.value());
  const width=computed(()=>Math.floor(measured.value));
  const expenses=shallowRef<ReturnType<typeof dockExpenses>>(null);
  const measure=()=>{expenses.value=dockExpenses(root);};
  let cancel:(()=>void)|undefined;
  const unsub=source.subscribe(()=>{cancel?.();measured.value=source.value();measure();});
  // 仅在安装壳或原尺寸监听回调时取 CSS，拖动帧直接读缓存。
  onMounted(measure);
  const left=ref(Number(stored("chatcoder.native.left"))||260);
  const right=ref(Number(stored("chatcoder.native.right"))||400);
  // 沿用旧版 #root 的停靠约束（包括已存左宽及折叠状态），不用窗口外框宽度。
  const inspectorFits=computed(()=>layoutSnapshot(()=>width.value,left.value,right.value,
    sidebarHidden.value,false,false,true)().fits);
  // 缩窗只暂时隐藏停靠栏。保留面板键、会话标签及拖栏宽度，拉宽后自然恢复。
  const shown=computed(()=>!!scope.panel&&(scope.route!=="chat"||scope.full||inspectorFits.value));
  const read=(l:number,r:number,prior?:LayoutSnapshot)=>{
    const current=solveLayout(width.value,l,r,sidebarHidden.value,shown.value,scope.full,prior);
    const chrome=expenses.value;
    if(!chrome||scope.route!=="chat"||!shown.value||current.full||current.toolDrawer)return current;
    const folded=sidebarHidden.value||current.navDrawer;
    const budget=measured.value-(folded?0:current.left)-chrome.fixed-(folded?chrome.folded:0);
    if(budget<paneLimits.right)return current;
    const preferred=Math.max(Number.isFinite(r)?r:paneLimits.right,paneLimits.right);
    return {...current,right:Math.min(preferred,budget,paneLimits.rightSavedMax)};
  };
  const layout=computed<LayoutSnapshot>(previous=>{
    const next=read(left.value,right.value,previous);
    return previous&&sameLayout(previous,next)?previous:next;
  });
  const hidden=computed(()=>layout.value.navDrawer?!drawer.value:sidebarHidden.value);
  watch(()=>[layout.value.navDrawer,scope.panel,scope.full,sidebarHidden.value],()=>{
    cancel?.();if(!layout.value.navDrawer)drawer.value=false;
  });
  function toggle(){
    if(layout.value.navDrawer)drawer.value=!drawer.value;
    else sidebarHidden.value=!sidebarHidden.value;
  }
  function divider(side:"left"|"right"):DividerModel{
    const leftSide=side==="left",initial=layout.value;
    const val=leftSide?left:right;
    const disabled=scope.full||(leftSide?(hidden.value||initial.navDrawer):(!shown.value||initial.toolDrawer));
    const base=initial[side],minimum=paneLimits[side];
    const cap=leftSide?read(99999,right.value,initial).left:read(left.value,99999,initial).right;
    const sign=leftSide?1:-1;
    let handle:HTMLDivElement|null=null;
    function setHandleY(y:number){
      if(!handle || !Number.isFinite(y))return;
      const rect=handle.getBoundingClientRect();
      const offset=Math.max(0,Math.min(rect.height,y-rect.top));
      handle.style.setProperty("--handle-y",Math.round(offset)+"px");
    }
    const clamp=(n:number)=>Math.min(cap,Math.max(minimum,Math.round(n)));
    function commit(n:number){
      val.value=Math.round(clamp(n));
      persist("chatcoder.native."+side,String(val.value));
    }
    return {
      side,english:scope.language==="en",width:Math.round(base),minimum,maximum:Math.round(cap),disabled,
      link(el){
        handle=el;
        if (!el) return;
        el.style.removeProperty("--handle-y");
      },
      hover(y){
        setHandleY(y);
      },
      adjust(e){
        if(disabled||e.isComposing||e.altKey||e.metaKey||e.ctrlKey)return;
        let next:number;
        if(e.key==="Home")next=minimum;
        else if(e.key==="End")next=cap;
        else if(e.key==="ArrowRight"||e.key==="ArrowLeft")
          next=base+(e.key==="ArrowRight"?1:-1)*sign*(e.shiftKey?32:8);
        else return;
        e.preventDefault();commit(next);
      },
      start(e){
        if(cancel||disabled)return null;
        e.preventDefault();
        const root=(e.currentTarget as HTMLElement).closest<HTMLElement>(".wb-shell");
        const a=root?.querySelector<HTMLElement>(".app-pane-left");
        const b=root?.querySelector<HTMLElement>(".app-pane-right");
        if(!root||!a||!b)return null;
        let raf=0,ended=false,x=base,release=()=>{};
        const shield=document.createElement("div");
        shield.className="panel-drag-shield";
        document.body.appendChild(shield);
        frames.interact(true);
        document.body.classList.add("panel-dragging");
        handle?.classList.add("is-dragging");
        window.dispatchEvent(new Event("chatcoder:panel-drag-start"));
        let lastLeft=initial.left,lastRight=initial.right;
        const render=()=>{
          raf=0;
          const l=leftSide?read(x,right.value,initial):read(left.value,x,initial);
          if(leftSide&&lastLeft!==l.left){
            lastLeft=l.left;
            a.style.width=a.style.flexBasis=l.left+"px";
            // 分隔条手势中不改继承到所有后代节点的 --pane-w、--left-w。
            // 仅面板自身 width/flex-basis 参与实时布局；继承变量在松手后统一提交。
          }
          if(scope.panel&&lastRight!==l.right){
            lastRight=l.right;
            b.style.width=b.style.flexBasis=l.right+"px";
          }
        };
        const abort=()=>finish(false);
        function finish(save:boolean){
          if(ended)return;
          ended=true;
          if(raf)cancelAnimationFrame(raf);
          if(save)commit(x);else x=base;
          render();release();cancel=undefined;
          window.removeEventListener("blur",abort);
          shield.remove();
          handle?.classList.remove("is-dragging");
          frames.interact(false);
          document.body.classList.remove("panel-dragging");
          window.dispatchEvent(new Event("chatcoder:panel-drag-end"));
        }
        cancel=abort;
        window.addEventListener("blur",abort);
        return {
          move(ev){setHandleY(ev.clientY);x=clamp(base+(ev.clientX-e.clientX)*sign);if(!raf)raf=requestAnimationFrame(render);},
          finish,onEnd(fn){release=fn;},
        };
      },
    };
  }
  onBeforeUnmount(()=>{cancel?.();unsub();});
  return {layout,hidden,toggle,divider,shown,inspectorFits};
}
