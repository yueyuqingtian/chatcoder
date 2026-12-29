/** DSH 左栏动作。路由仅由受控菜单回调触发，不从偏好读取函数或额外入口。 */
import { h, ref, nextTick, onBeforeUnmount, onMounted, type VNode } from "vue";
import { NButton, NPopover } from "naive-ui";
import { PANEL_ACTIONS,PANEL_MODULE,navigationProps,panelPrefsKey,panelOutlet,readNavPins,
  type PanelAction,type PanelProps } from "../core/navigationActions";
import type { MainAction } from "./mainNavigation";
import { glyph } from "../design/glyph";
import "./navigationPins.css";

type Draw=(owner:PanelProps,en:boolean)=>VNode[];
function controls(owner:PanelProps,en:boolean){
  return owner.entries.map(entry=>{
    const change=entry.pinned?(en?"Unpin":"取消固定"):(en?"Pin":"固定");
    return h("div",{class:"wb-nav-choice",key:entry.id,role:"group","aria-label":entry.label},[
      h(NButton,{quaternary:true,size:"small",attrType:"button",class:"wb-nav-open",
        "aria-current":entry.active?"page":undefined,onClick:()=>owner.onOpen(entry.id)},
      {default:()=>entry.label}),
      h(NButton,{quaternary:true,size:"small",attrType:"button",class:"wb-nav-pin",
        "aria-label":change+" "+entry.label,"aria-pressed":entry.pinned,
        onClick:()=>owner.onPinnedChange(entry.id,!entry.pinned)},
      {default:()=>[entry.pinned?glyph("",13,"m4 12 5 5L20 6"):null,change]}),
    ]);
  });
}
const local:PanelAction<Draw>={
  id:"chatcoder.navigation-pins",
  manifest:{name:"@chatcoder/navigation-pins",exports:{"./client":"./client.js"},
    dsh:{client:{platform:"web",inject:[PANEL_MODULE]}}},
  factory:()=>({inject:["slots"],apply({slots}){
    slots.inject(PANEL_ACTIONS,()=>slots.register({name:PANEL_ACTIONS,id:"chatcoder.navigation-pins",order:100},controls));
  }}),
};
const outlet=panelOutlet([local]);
if(import.meta.hot)import.meta.hot.dispose(outlet.dispose);

function read(){
  try{return readNavPins(localStorage.getItem(panelPrefsKey));}
  catch{return [];}
}
export function useNavigationPins(input:{readonly items:readonly MainAction[];readonly en:boolean}){
  const rows=ref(outlet.rows());
  const off=outlet.subscribe(()=>{rows.value=outlet.rows();});
  const hidden=ref(read());
  const shown=ref(false),notice=ref("");
  const dock=ref<HTMLElement>(),body=ref<HTMLElement>();
  let turn=0;
  const trigger=()=>dock.value?.querySelector<HTMLButtonElement>(".wb-nav-more");
  const items=()=>[...body.value?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")??[]];
  function close(restore=true){
    if(!shown.value)return;
    ++turn;
    shown.value=false;
    notice.value="";
    if(restore)trigger()?.focus({preventScroll:true});
  }
  function open(last=false){
    if(shown.value){close();return;}
    const id=++turn;
    shown.value=true;
    void nextTick(()=>{if(id===turn)items().at(last?-1:0)?.focus({preventScroll:true});});
  }
  function change(next:string[]){
    hidden.value=next;
    try{localStorage.setItem(panelPrefsKey,JSON.stringify(next));notice.value="";}
    catch{notice.value=input.en?"Saved for this window only.":"只在当前窗口生效。";}
  }
  function keydown(e:KeyboardEvent){
    if(e.isComposing||e.keyCode===229||e.defaultPrevented||e.ctrlKey||e.metaKey||e.altKey)return;
    if(!shown.value){
      if(e.key==="ArrowDown"||e.key==="ArrowUp"){e.preventDefault();e.stopPropagation();open(e.key==="ArrowUp");}
      return;
    }
    if(e.key==="Escape"){e.preventDefault();e.stopPropagation();close();return;}
    const targets=items(),i=targets.indexOf(e.target as HTMLButtonElement),n=targets.length;
    if(!n)return;
    let j=-1;
    if(e.key==="Tab")j=(i+(e.shiftKey?n-1:1))%n;
    else if(e.key==="Home")j=0;
    else if(e.key==="End")j=n-1;
    else if(e.key==="ArrowDown")j=i===n-1?0:Math.min(n-1,i+2);
    else if(e.key==="ArrowUp")j=i===n-1?Math.max(0,i-2):i<2?n-1:i-2;
    else if((e.key==="ArrowRight"||e.key==="ArrowLeft")&&i<n-1)j=i^1;
    if(j<0)return;
    e.preventDefault();e.stopPropagation();
    targets[j]?.focus({preventScroll:true});
  }
  function outside(e:Event){
    if(!shown.value||!(e.target instanceof Node)||dock.value?.contains(e.target)||body.value?.contains(e.target))return;
    close(false);
  }
  function sync(e:StorageEvent){
    if(e.key===panelPrefsKey||e.key===null)hidden.value=read();
  }
  onMounted(()=>{
    document.addEventListener("pointerdown",outside,true);
    document.addEventListener("focusin",outside,true);
    window.addEventListener("storage",sync);
  });
  onBeforeUnmount(()=>{
    off();close(false);
    document.removeEventListener("pointerdown",outside,true);
    document.removeEventListener("focusin",outside,true);
    window.removeEventListener("storage",sync);
  });
  function more(){
    if(!rows.value.length)return null;
    const name=input.en?"Customize navigation":"自定义导航";
    const id=turn;
    return h("div",{ref:dock,class:"wb-nav-tail",onKeydown:keydown},[
      h(NPopover,{trigger:"manual",show:shown.value,raw:true,showArrow:false,to:false,placement:"bottom-end",animated:false,
        style:{background:"transparent",boxShadow:"none"}},{
        trigger:()=>h(NButton,{quaternary:true,attrType:"button",size:"small",class:"wb-nav-more",
          "aria-haspopup":"dialog","aria-expanded":shown.value,"aria-label":name,onClick:()=>open()},
        {default:()=>glyph("",16,"M5 11h1v2H5zm6.5 0h1v2h-1zm6.5 0h1v2h-1z")}),
        default:()=>{
          const owner=navigationProps(()=>input.items,()=>hidden.value,change,close,
            ()=>id===turn&&shown.value&&!!dock.value?.isConnected&&!dock.value.closest("[inert]"));
          return h("div",{class:"wb-nav-options",role:"dialog","aria-label":name,ref:body},[
            ...rows.value.flatMap(item=>item.view(owner,input.en)),
            notice.value&&h("span",{role:"status"},notice.value),
            h(NButton,{quaternary:true,attrType:"button",size:"small",class:"wb-nav-done",onClick:owner.onDismiss},
              {default:()=>input.en?"Done":"完成"}),
          ]);
        },
      }),
    ]);
  }
  return {more,isVisible:(key:string)=>!rows.value.length||!hidden.value.includes(key)};
}
