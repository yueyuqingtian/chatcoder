import { h, nextTick, type VNode } from "vue";
import { NButton,NDropdown,NSpin,NTooltip } from "naive-ui";
import { glyph } from "../design/glyph";
import "./browser.css";

const world="M2 12h20M12 2a10 10 0 1 1-.01 0M12 2c-5 5-5 15 0 20 5-5 5-15 0-20";
const sparkle="M9 3c0 6-3 9-7 9 4 0 7 3 7 9 0-6 3-9 7-9-4 0-7-3-7-9ZM18 2v7M15 5h6";
const close="M6 6l12 12M6 18 18 6";
const folder="M3 5h7l2 3h9v12H3Z";
const dots="M4 12h.1m7.8 0h.1m7.8 0h.1";
function tip(title:string,trigger:()=>VNode){
  return h(NTooltip,{delay:420,style:{maxWidth:"min(420px,90vw)",overflowWrap:"anywhere"}},{trigger,default:()=>title});
}
function iconButton(label:string,path:string,use:()=>void,disabled=false,pressed?:boolean){
  return tip(label,()=>h(NButton,{size:"tiny",circle:true,quaternary:true,disabled,"aria-label":label,
    "aria-pressed":pressed,onClick:(e:MouseEvent)=>{e.stopPropagation();use();},
    onDblclick:(e:MouseEvent)=>e.stopPropagation()},{default:()=>glyph("",14,path)}));
}
type Item={name:string;disabled?:boolean;open():void;group?:boolean};
function menu(label:string,path:string,items:Item[],disabled=false,loading=false,caption?:string){
  return h(NDropdown,{trigger:"click",disabled,placement:"bottom-end",scrollable:true,
    style:{maxWidth:"min(440px,90vw)",maxHeight:"min(65vh,480px)"},
    options:items.map((item,key)=>({label:item.name,key,disabled:item.disabled||item.group})),
    onSelect:(i:number)=>{if(!items[i]?.disabled&&!items[i]?.group)items[i]?.open();}},
  {default:()=>h(NButton,{size:"tiny",quaternary:true,circle:!caption,disabled,loading,"aria-label":label,
    class:caption?"bp-bookmark":"","aria-haspopup":"menu"},{default:()=>[glyph("",14,path),caption&&h("span",caption)]})});
}
function favicon(src?:string|null){
  return src?h("img",{key:src,src,alt:"",width:14,height:14,referrerpolicy:"no-referrer",
    onError:(e:Event)=>{if(e.currentTarget instanceof HTMLImageElement)e.currentTarget.style.visibility="hidden";}}):glyph("",13,world);
}
export type TabView={
  key:string;label:string;active:boolean;pinned?:boolean;ai:boolean;working:boolean;
  loading?:boolean;favicon?:string|null;focus():void;close():void;togglePin():void;menu(x:number,y:number):void;
};
export function tabs(list:TabView[],create:()=>void,restore:()=>void,hasClosed:boolean){
  function select(e:KeyboardEvent,tab:TabView,index:number){
    if(e.target!==e.currentTarget||e.isComposing||e.keyCode===229)return;
    const el=e.currentTarget as HTMLElement;
    if(e.key==="Enter"||e.key===" "){e.preventDefault();tab.focus();}
    else if(e.key==="ContextMenu"||(e.key==="F10"&&e.shiftKey)){
      e.preventDefault();const box=el.getBoundingClientRect();tab.menu(box.left,box.bottom);
    }else{
      const n=list.length,next=e.key==="ArrowLeft"?(index+n-1)%n:e.key==="ArrowRight"?(index+1)%n:e.key==="Home"?0:e.key==="End"?n-1:-1;
      if(next<0)return;
      e.preventDefault();e.stopPropagation();const group=el.parentElement;
      list[next].focus();
      void nextTick(()=>group?.querySelectorAll<HTMLElement>("[role=tab]")[next]?.focus());
    }
  }
  function reveal(el:unknown){
    if(el instanceof HTMLElement&&el.offsetWidth)el.scrollIntoView({block:"nearest",inline:"nearest"});
  }
  return h("div",{class:"bp-tabs wb-browse-tabs"},[
    h("div",{class:"bp-tabs-list",role:"tablist","aria-label":"浏览器标签页"},list.map((t,i)=>h("div",{
      key:t.key,class:["bp-tab",t.active&&"is-active",t.ai&&"is-ai"],role:"tab","aria-selected":t.active,"aria-label":t.label,
      tabindex:t.active?0:-1,onClick:t.focus,onKeydown:(e:KeyboardEvent)=>select(e,t,i),
      onVnodeMounted:n=>{if(t.active)reveal(n.el);},
      onVnodeUpdated:(n,old)=>{if(t.active&&!old?.props?.["aria-selected"])reveal(n.el);},
      onAuxclick:(e:MouseEvent)=>{if(e.button===1&&!t.pinned){e.preventDefault();t.close();}},
      onDblclick:t.togglePin,onContextmenu:(e:MouseEvent)=>{e.preventDefault();t.menu(e.clientX,e.clientY);},
    },[
      h("span",{class:"bp-tab-ic"},[t.loading?h(NSpin,{size:12}):t.ai?glyph("",13,sparkle):favicon(t.favicon)]),
      tip(t.label,()=>h("span",{class:"bp-tab-title"},t.label)),t.working&&h("span",{class:"bp-tab-dot","aria-label":"AI 正在操作"}),
      t.pinned?h("span",{class:"bp-tab-pin","aria-label":"已固定"},[glyph("",13,"M7 3h10m-9 0v7l-4 4h16l-4-4V3m-4 11v8")]):
        iconButton("关闭标签："+t.label,close,t.close),
    ]))),
    iconButton("恢复最近关闭的标签页","M3 4v6h6M3 10a9 9 0 1 1 0 5M12 6v6l4 2",restore,!hasClosed),
    iconButton("新建标签页","M12 4v16M4 12h16",create),
  ]);
}
export function navigation(v:{
  back:boolean;forward:boolean;loading:boolean;addressed:boolean;home:boolean;
  previous():void;next():void;stop():void;reload():void;start():void;
}){
  return h("div",{class:"bp-tool-group bp-nav"},[
    iconButton("后退","M20 12H4m7-7-7 7 7 7",v.previous,!v.back),
    iconButton("前进","M4 12h16m-7-7 7 7-7 7",v.next,!v.forward),
    v.loading?iconButton("停止加载",close,v.stop):
      iconButton("刷新","M4 3v7h7M4 10a8 8 0 1 1 0 5",v.reload,!v.addressed),
    iconButton("回到起始页","M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z",v.start,v.home),
  ]);
}
export function tools(v:{
  selecting:boolean;attach:boolean;imageAttachment?:boolean;desktop:boolean;capture:boolean;addressed:boolean;fresh:boolean;
  toggle():void;viewport():void;all():void;region():void;composer():void;analyse():void;diagnose():void;multi():void;downloads():void;
}){
  return [
    iconButton(v.selecting?"退出标注（Esc）":"选择网页元素并标注","M4 10a8 8 0 1 1 0 4M2 12h7m6 0h7M12 2v7m0 6v7",
      v.toggle,!v.attach,v.selecting),
    menu("截图标注","M2 7h5l2-3h6l2 3h5v13H2ZM16 13a4 4 0 1 1-8 0 4 4 0 0 1 8 0",[
      {name:"标注当前视口",open:v.viewport},{name:"标注整页长图",open:v.all},{name:"框选区域",open:v.region},
      {name:"直接添加视口截图到对话",open:v.composer,disabled:!v.attach||v.imageAttachment===false},
    ],v.capture||!v.addressed||!v.desktop,v.capture),
    menu("网页 AI 操作",sparkle,[
      {name:"分析当前页面",open:v.analyse},{name:"诊断页面报错",open:v.diagnose},{name:"连续标注多个元素",open:v.multi},
    ],!v.attach||v.capture),
    h("span",{class:"bp-download-slot"},[
      iconButton("下载","M12 3v13m-6-6 6 6 6-6M4 19v2h16v-2",v.downloads,!v.desktop),
      v.fresh&&h("span",{class:"bp-download-dot","aria-label":"有新的下载"}),
    ]),
  ];
}
export type Bookmark={id:number|string;name:string;icon?:string;open():void;context(x:number,y:number):void};
export function bookmarks(direct:Bookmark[],groups:[string,Item[]][],manage:()=>void){
  return h("div",{class:"bp-bookmarks-bar","aria-label":"书签栏"},[
    ...direct.slice(0,4).map(b=>tip(b.name,()=>h(NButton,{key:b.id,size:"tiny",quaternary:true,class:"bp-bookmark",
      onClick:b.open,onContextmenu:(e:MouseEvent)=>{e.preventDefault();b.context(e.clientX,e.clientY);}},
      {default:()=>[favicon(b.icon),h("span",b.name)]}))),
    ...groups.slice(0,2).map(([name,items])=>menu(name,folder,items,false,false,name)),
    menu("书签栏更多",dots,[
      ...direct.slice(4),...groups.slice(2).flatMap(([name,items])=>[{name,group:true,open:()=>{}},...items]),
      {name:"管理书签",open:manage},
    ]),
  ]);
}
