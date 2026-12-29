/** 窗口控件仅消费可用性、文字及受限回调，不读取客户端对象或会话内容。 */
import { defineComponent,h,nextTick,onBeforeUnmount,ref,type PropType } from "vue";
import { NPopover } from "naive-ui";
import { command } from "./commandHint";
import BrandLogo from "../design/BrandLogo.vue";
import { glyph } from "../design/glyph";
import "./windowChrome.css";

type Action={label:string;invoke?:()=>void};
export interface Controls{
  panel:Action&{nativeActivate?:(event:MouseEvent)=>void};fullscreen:Action;available:boolean;shown:boolean;full:boolean;busy:boolean;
  minimize:Action;maximize:Action;close:Action;
}
export interface Navigation{
  toggle:Action;back:Action;forward:Action;collapsed:boolean;
  mode:{team:boolean;label:string;regular:[string,string];collaboration:[string,string];select:(team:boolean)=>void};
  brand:{body:string;eye:string;light:string;blue:string};
}

// 与旧 icons.tsx opticalStroke 保持一致，避免缩放图标或小箭头线宽失衡
function opticalStroke(px:number){
  if(px<=12)return 2.2;
  if(px<18)return 2.2-(px-12)*0.08;
  return Math.max(1.45,1.72-(px-18)*0.04);
}
function legacyIcon(d:string,size:number,cls=""){
  return h("svg",{
    width:size,height:size,viewBox:"0 0 24 24",fill:"none",stroke:"currentColor",
    "stroke-width":opticalStroke(size).toFixed(2),"stroke-linecap":"round","stroke-linejoin":"round",
    class:["ic",cls].filter(Boolean).join(" "),"aria-hidden":true,
  },[h("path",{d})]);
}
function panel(right:boolean,open:boolean){
  const scale=1.19;
  const stroke=(opticalStroke(16)/scale).toFixed(2);
  return h("svg",{width:16,height:16,viewBox:"0 0 24 24",fill:"none",stroke:"currentColor",
    "stroke-linecap":"round","stroke-linejoin":"round",
    class:"ic "+(right?"ic-panel-right":"ic-panel-left"),"aria-hidden":true,"data-open":String(open)},[
    h("g",{transform:`translate(12 12) scale(${scale}) translate(-12 -12)`,"stroke-width":stroke},[
      h("g",{transform:right?"translate(24 0) scale(-1 1)":undefined},[
        h("path",{class:"ic-pane",d:"M9 4H6.5A3.5 3.5 0 0 0 3 7.5v9A3.5 3.5 0 0 0 6.5 20H9z"}),
        h("rect",{x:3,y:4,width:18,height:16,rx:3.5}),h("path",{d:"M9 4v16"}),
      ]),
    ]),
  ]);
}

export function windowButtons(m:Controls){
  return h("div",{class:["win-cluster","wb-win-cluster",m.shown&&"is-panel",m.available&&"has-panel"],
    "data-window-controls":"vue"},[
    h("span",{class:"wc-slot wc-slot-fs","aria-hidden":m.shown?undefined:true},[
      command(m.fullscreen,"wc-btn"+(m.full?" is-on":""),()=>glyph("",16,m.full?
        "M9 3v6H3m18 0h-6V3M3 15h6v6m6 0v-6h6":"M3 9V3h6m6 0h6v6M3 15v6h6m6 0h6v-6"),{
        "aria-pressed":m.full,tabindex:m.shown?0:-1,
      }),
    ]),
    h("span",{class:"wc-slot wc-slot-panel","aria-hidden":m.available?undefined:true},[
      command(m.panel,"wc-btn",()=>[
        panel(true,m.shown),...(!m.shown&&m.busy?[h("span",{class:"tb-ai-dot","aria-hidden":true})]:[]),
      ],{"aria-expanded":m.shown,tabindex:m.available?0:-1}),
      h("span",{class:"wc-sep","aria-hidden":true}),
    ]),
    command(m.minimize,"wc-btn",()=>glyph("",16,"M4 12h16")),
    command(m.maximize,"wc-btn",()=>glyph("",16,"M5 4h14q1 0 1 1v14q0 1-1 1H5q-1 0-1-1V5q0-1 1-1Z")),
    command(m.close,"wc-btn wc-close",()=>glyph("",16,"M5 5l14 14M19 5 5 19")),
  ]);
}

// 复用 legacy icons.tsx 的 message / team / check / chevron 轮廓，保证导航浮层 1:1 几何
const LEGACY_MSG="M8 20l-5 2 1.3-5A9.3 9.3 0 1 1 8 20ZM8.5 10h7M8.5 14h4";
const LEGACY_TEAM="M13 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM2 20c0-7 14-7 14 0M17 4.5a4 4 0 0 1 0 7.5m1.5 3q3.5 1 3.5 5";
const LEGACY_CHECK="M4 12.5 9.5 18 20 6";
const LEGACY_DOWN="M6 9l6 6 6-6";
const LEGACY_LEFT="M15 18l-6-6 6-6";
const LEGACY_RIGHT="M9 18l6-6-6-6";
export const NavigationBar=defineComponent({
  name:"WindowNavigation",
  props:{model:{type:Object as PropType<Navigation>,required:true}},
  setup(props){
    const cluster=ref<HTMLElement>();
    const menu=ref<HTMLElement>();
    const shown=ref(false);
    const trigger=()=>cluster.value?.querySelector<HTMLButtonElement>(".wb-mode-switch");
    const shell=()=>cluster.value?.closest(".app-shell");
    const items=()=>menu.value?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]');
    let first=0;
    const buttonFocus=()=>trigger()?.focus({preventScroll:true});
    function close(restore=true){
      if(!shown.value)return;
      shown.value=false;shell()?.removeAttribute("data-mode-menu");
      if(restore)buttonFocus();
    }
    function show(index:number){
      if(shown.value){close();return;}
      first=index;
      shown.value=true;shell()?.setAttribute("data-mode-menu","open");
      void nextTick(()=>{if(shown.value)items()?.[first]?.focus({preventScroll:true});});
    }
    function choose(team:boolean){
      if(!shown.value)return;
      close();
      if(props.model.mode.team!==team)props.model.mode.select(team);
    }
    function nav(e:KeyboardEvent){
      if(e.isComposing||e.keyCode===229||e.defaultPrevented||e.ctrlKey||e.metaKey||e.altKey)return;
      if(!shown.value){
        if(e.key==="ArrowDown"||e.key==="ArrowUp"){
          e.preventDefault();e.stopPropagation();show(e.key==="ArrowUp"?1:0);
        }
        return;
      }
      if(e.key==="Escape"){e.preventDefault();e.stopPropagation();close();return;}
      if(e.key==="Tab"){close();return;}
      const nodes=items();
      if(!nodes?.length)return;
      const i=document.activeElement===nodes[1]?1:0;
      const j=e.key==="Home"?0:e.key==="End"?1:e.key==="ArrowDown"||e.key==="ArrowUp"?1-i:-1;
      if(j>=0){e.preventDefault();e.stopPropagation();nodes[j]?.focus({preventScroll:true});}
    }
    function blur(event:FocusEvent){
      const target=event.relatedTarget;
      if(target instanceof Node&&!menu.value?.contains(target)&&!trigger()?.contains(target))close(false);
    }
    onBeforeUnmount(()=>close(false));
    return ()=>{
      const m=props.model,mode=m.mode;
      const title=mode.team?mode.collaboration[0]:mode.regular[0];
      const option=(team:boolean)=>{
        const current=mode.team===team,[caption,hint]=team?mode.collaboration:mode.regular;
        return h("button",{class:"ui-menu-item mode-switch-option",type:"button",role:"menuitemradio",tabindex:-1,
          "aria-checked":current,"data-state":current?"checked":"unchecked",onClick:()=>choose(team)},[
          legacyIcon(team?LEGACY_TEAM:LEGACY_MSG,16,team?"ic-users":"ic-message-square"),
          h("span",{class:"mode-switch-copy"},[h("strong",caption),h("small",hint)]),
          h("span",{class:"mode-switch-check"},current?[legacyIcon(LEGACY_CHECK,15,"ic-check")]:[]),
        ]);
      };
      return h("div",{ref:cluster,class:"nav-cluster wb-nav-cluster","data-window-navigation":"vue"},[
        h(NPopover,{raw:true,animated:false,trigger:"manual",showArrow:false,placement:"bottom-start",show:shown.value,
          onClickoutside:(e:MouseEvent)=>{
            if(e.target instanceof Node&&!trigger()?.contains(e.target))close(false);
          }},{
          trigger:()=>h("button",{class:"btn btn-ghost btn-md wb-mode-switch",type:"button","aria-label":mode.label,
            style:{"-webkit-app-region":"no-drag"},"aria-description":title,"aria-expanded":shown.value,
            "aria-haspopup":"menu","data-state":shown.value?"open":"closed",
            onClick:()=>show(mode.team?1:0),onKeydown:nav,onFocusout:blur,
          },[h(BrandLogo,{size:20,decorative:true}),h("strong",title),legacyIcon(LEGACY_DOWN,12,"ic-chevron-down")]),
          default:()=>h("div",{ref:menu,class:"ui-menu-content mode-switch-menu wb-mode-popup",role:"menu",
            "aria-label":mode.label,onKeydown:nav,onFocusout:blur,
            onVnodeMounted:()=>{if(shown.value)items()?.[first]?.focus({preventScroll:true});},
          },[option(false),option(true)]),
        }),
        command(m.toggle,"sb-nav-arrow",()=>panel(false,!m.collapsed),{"aria-expanded":!m.collapsed}),
        command(m.back,"sb-nav-arrow",()=>legacyIcon(LEGACY_LEFT,16,"ic-chevron-left")),
        command(m.forward,"sb-nav-arrow",()=>legacyIcon(LEGACY_RIGHT,16,"ic-chevron-right")),
      ]);
    };
  },
});
