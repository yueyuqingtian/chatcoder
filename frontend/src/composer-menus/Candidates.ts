import { computed,defineComponent,h,nextTick,onBeforeUnmount,onMounted,ref,watch,type PropType,type VNodeChild } from "vue";
import { NButton,NSwitch,NTooltip } from "naive-ui";
import { glyph } from "../design/glyph";
import { OptionLens } from "../design/optionLens";
import "./candidates.css";

export type Candidate={
  key:string;label:string;detail:string;icon:()=>VNodeChild;
  archived?:boolean;date?:string;selected?:boolean;
};
type Group={
  key:string;title:string;offset:number;length:number;
  loading?:boolean;error?:string;retry?:()=>void;
  more?:string;load?:()=>void;empty?:string;
};
type Category="all"|"session"|"file";
type Filters={
  category:Category;archived:boolean;allProjects:boolean;
  select(value:Category):void;archive(value:boolean):void;projects(all:boolean):void;
  archiveDisabled?:boolean;projectsDisabled?:boolean;
  archiveReason?:string;projectsReason?:string;
  en?:boolean;
};
export type Menu={
  id:string;index:number;count:number;groups:Group[];get(i:number):Candidate;
  filters?:Filters;disabledCount?:number;manage?():void;
  en?:boolean;status?:string;query?:string;
  micro?:{create():void;install():void};
  mount(el:HTMLDivElement|null):void;
  indexOf(i:number):void;pick(i:number,keep?:boolean):void;close():void;
};

function highlight(value:string,query?:string){
  const pos=query?value.toLowerCase().indexOf(query.toLowerCase()):-1;
  if(!query||pos<0)return value;
  return [value.slice(0,pos),h("mark",value.slice(pos,pos+query.length)),value.slice(pos+query.length)];
}
function tip(text:string,trigger:()=>VNodeChild){
  return h(NTooltip,{delay:440,style:{maxWidth:"min(460px,82vw)",whiteSpace:"pre-wrap",overflowWrap:"anywhere"}},
    {trigger,default:()=>text});
}
function small(name:string,click?:()=>void,disabled=false){
  return h(NButton,{size:"tiny",onClick:click,disabled},{default:()=>name});
}
function choice(v:Filters){
  const en=!!v.en;
  const categories:[Category,string][]=en
    ?[["all","All"],["session","Sessions"],["file","Files"]]
    :[["all","全部"],["session","会话"],["file","文件"]];
  const archiveControl=()=>h("div",{class:"mention-archive"},[
    h("span",en?"Show archived":"显示归档"),
    h(NSwitch,{size:"small","aria-label":en?"Show archived conversations":"显示归档会话",
      value:v.archived,disabled:!!v.archiveDisabled,onUpdateValue:v.archive}),
  ]);
  const scopeControl=()=>h("select",{"aria-label":en?"Conversation project scope":"会话项目范围",
    value:v.allProjects?"all":"current",disabled:!!v.projectsDisabled,
    onChange:(e:Event)=>v.projects((e.target as HTMLSelectElement).value==="all")},[
    h("option",{value:"current"},en?"Current project":"当前项目"),
    h("option",{value:"all"},en?"All projects":"全部项目"),
  ]);
  return h("div",{class:"mention-filters"},[
    h("div",{class:"mention-categories",role:"group","aria-label":en?"Reference kind":"引用类型"},categories.map(([key,label])=>
      h(NButton,{key,size:"tiny",quaternary:v.category!==key,secondary:v.category===key,
        type:v.category===key?"primary":"default","aria-pressed":v.category===key,
        onClick:()=>v.select(key)},{default:()=>label}))),
    v.category!=="file"&&h("div",{class:"mention-filter-actions"},[
      v.archiveReason?tip(v.archiveReason,archiveControl):archiveControl(),
      // 保留原生组合框的键盘与输入法行为，避免向列表外再套一层传送浮窗。
      v.projectsReason?tip(v.projectsReason,scopeControl):scopeControl(),
    ]),
  ]);
}

const threshold=48;
const Results=defineComponent({
  props:{menu:{type:Object as PropType<Menu>,required:true},group:{type:Object as PropType<Group>,required:true}},
  setup(p){
    const layer=ref<HTMLDivElement>(),top=ref(0),visible=ref(9);
    const bounded=computed(()=>p.group.length>threshold);
    const window=computed(()=>{
      const {length,offset}=p.group;
      if(!bounded.value)return Array.from({length},(_,i)=>i);
      const rows=Math.min(length,visible.value+10);
      const start=Math.max(0,Math.min(length-rows,top.value-5));
      const keep=Array.from({length:rows},(_,i)=>start+i);
      // 键盘跨端环绕需要选中节点同步存在。只保留这一项，让宿主按其 rect 滚动列表，而非滚消息流。
      const current=p.menu.index-offset;
      if(current>=0&&current<length&&!keep.includes(current)){
        if(current<start)keep.unshift(current);else keep.push(current);
      }
      return keep;
    });
    let list:HTMLElement|null=null,observer:ResizeObserver|undefined,frame=0;
    function measure(){
      const el=layer.value;
      if(!el||!list||!bounded.value)return;
      const rect=el.getBoundingClientRect(),step=rect.height/p.group.length;
      if(step<=0)return;
      visible.value=Math.max(1,Math.ceil(list.clientHeight/step));
      top.value=Math.floor((list.getBoundingClientRect().top-rect.top)/step);
    }
    function queue(){
      if(!frame&&bounded.value)frame=requestAnimationFrame(()=>{frame=0;measure();});
    }
    onMounted(()=>{
      if(!layer.value)return;
      list=layer.value.closest<HTMLElement>(".mention-list");
      if(!list)return;
      list.addEventListener("scroll",queue,{passive:true});
      observer=new ResizeObserver(queue);
      observer.observe(layer.value);observer.observe(list);measure();
    });
    watch(()=>[p.group.offset,p.group.length],()=>void nextTick(queue));
    onBeforeUnmount(()=>{list?.removeEventListener("scroll",queue);observer?.disconnect();cancelAnimationFrame(frame);});

    function render(local:number){
      const {menu:m,group:g}=p;
      const i=g.offset+local,item=m.get(i),selected=i===m.index;
      return h("div",{key:item.key,role:"presentation",class:"wb-candidate",
        style:bounded.value?{top:"calc("+local+" * var(--candidate-step))"}:undefined},[
        tip(item.label+"\n"+item.detail,()=>h("button",{id:m.id+"-"+i,class:["mention-option",selected&&"active"],
          type:"button",role:"option",tabindex:-1,"aria-selected":selected,"aria-posinset":i+1,"aria-setsize":m.count,
          onMousemove:()=>{if(!selected)m.indexOf(i);},onClick:(e:MouseEvent)=>m.pick(i,e.ctrlKey||e.metaKey)},[
          h("span",{class:"mention-option-icon","aria-hidden":true},[item.icon()]),
          h("span",{class:"mention-option-copy"},[h("strong",highlight(item.label,m.query)),h("span",highlight(item.detail,m.query))]),
          item.selected&&h("span",{class:"mention-badge"},m.en?"Added":"已引用"),
          item.archived&&h("span",{class:"mention-badge"},m.en?"Archived":"已归档"),
          item.date&&h("time",{class:"mention-time"},item.date),
        ])),
      ]);
    }
    return ()=>h("div",{ref:layer,role:"presentation",class:["wb-candidates",bounded.value&&"is-window"],
      style:bounded.value?{height:"calc("+p.group.length+" * var(--candidate-step))"}:undefined},window.value.map(render));
  },
});

function section(m:Menu,group:Group){
  const en=!!m.en;
  const compact=m.query!==undefined&&m.filters?.category==="all";
  const status=group.error?[group.error,small(en?"Retry":"重试",group.retry)]:group.loading?(en?"Searching…":"正在查找…"):!group.length&&group.empty;
  return h("div",{role:"presentation",key:group.key},[
    h("div",{class:"mention-group-heading"},[group.title,
      compact&&group.more&&h(NButton,{size:"tiny",quaternary:true,disabled:group.loading,onClick:group.load},{default:()=>group.more})]),
    group.length>0&&h(Results,{group,menu:m}),
    status&&h("div",{class:"mention-status",role:"status"},status),
    !compact&&group.more&&h(NButton,{size:"tiny",class:"mention-more",disabled:group.loading,onClick:group.load},
      {default:()=>group.more}),
  ]);
}
function micro(v:NonNullable<Menu["micro"]>){
  return [
    h("div",{class:"mention-group-heading"},"微应用"),
    h("div",{class:"mention-status"},[
      h("span",[glyph("microapp",14)," 还没有微应用"]),
      tip("把创建诉求写进输入框，由 AI 生成微应用",()=>small("让 AI 创建",v.create)),
      tip("打开「拓展 → 微应用」，选择本地包或浏览社区",()=>small("去拓展里安装",v.install)),
    ]),
  ];
}
const fit=new WeakMap<HTMLElement,()=>void>();
function observeMenu(el:HTMLElement){
  const anchor=el.closest<HTMLElement>(".mention-anchor");
  if(!anchor)return;
  const main=el.closest<HTMLElement>(".app-main");
  const composer=el.closest<HTMLElement>(".composer, .native-composer, .mini-chat-composer");
  const pane=el.closest<HTMLElement>(".app-pane-right");
  const home=el.closest<HTMLElement>(".es-home, .wb-home");
  const dock=home&&composer?.closest<HTMLElement>(".es-composer");
  const bounds=[main,pane,home,el.closest<HTMLElement>(".mini-chat,.sd-panel,.native-chat")].filter((v):v is HTMLElement=>!!v);
  let raf=0;
  function apply(){
    raf=0;
    if(!anchor?.isConnected)return;
    const viewport=window.visualViewport;
    // 首页可独立滚动，不一定引发窗口 resize。按真实裁剪区与输入框测量，
    // 避免以上次弹层高度作为定位依据，尤其在窄屏向下翻转时。
    const clips=bounds.map(node=>node.getBoundingClientRect());
    const floor=Math.max(viewport?.offsetTop??0,...clips.map(rect=>rect.top));
    const ceiling=Math.min(viewport?viewport.offsetTop+viewport.height:innerHeight,...clips.map(rect=>rect.bottom));
    const box=(home||anchor.classList.contains("native-inline-mention"))&&composer?composer.getBoundingClientRect():null;
    const above=(box?box.top-8:anchor.getBoundingClientRect().bottom)-floor-10;
    const below=box?ceiling-box.bottom-18:0;
    const previous=anchor.hasAttribute("data-below");
    const flip=!!box&&above<180&&below>above+(previous?-12:12);
    if(previous!==flip) {
      anchor.toggleAttribute("data-below",flip);
      // 热图与外层输入栏分别成层，不能只提高候选自身；切回上方时让回工作区弹层。
      dock?.toggleAttribute("data-candidate-below",flip);
    }
    const room=Math.max(box?68:100,Math.floor(flip?below:above));
    if(el.style.getPropertyValue("--candidate-room")!==room+"px"){
      el.style.setProperty("--candidate-room",room+"px");
      el.toggleAttribute("data-tight",room<240);
      el.toggleAttribute("data-short",room<145);
    }
  }
  const queue=()=>{if(!raf)raf=requestAnimationFrame(apply);};
  const resize=new ResizeObserver(queue);
  for(const node of [anchor,...bounds,composer])if(node)resize.observe(node);
  home?.addEventListener("scroll",queue,{passive:true});
  window.visualViewport?.addEventListener("scroll",queue,{passive:true});
  window.addEventListener("resize",queue);
  window.visualViewport?.addEventListener("resize",queue);
  fit.set(el,()=>{
    resize.disconnect();cancelAnimationFrame(raf);
    anchor.removeAttribute("data-below");
    dock?.removeAttribute("data-candidate-below");
    home?.removeEventListener("scroll",queue);
    window.visualViewport?.removeEventListener("scroll",queue);
    window.removeEventListener("resize",queue);
    window.visualViewport?.removeEventListener("resize",queue);
    fit.delete(el);
  });
  apply();
}
export function candidates(m:Menu){
  const cmd=!m.filters;
  const en=!!m.en;
  const title=cmd?(en?"Commands & extensions":"命令与拓展"):(en?"Reference context":"引用上下文");
  const subtitle=cmd?(en?"Type a name to filter":"输入名称，快速查找"):m.query===undefined?
    (en?"Metadata only, keep chat focused":"按需读取，保持对话简洁"):(en?"Share recent excerpts and file paths":"会话附最近节选，文件按需读取");
  return h("div",{class:["mention-menu","wb-candidate-menu",cmd&&"command-menu"],role:"dialog","aria-label":title,
    onVnodeMounted:n=>{if(n.el instanceof HTMLElement)observeMenu(n.el);},
    onVnodeBeforeUnmount:n=>{if(n.el instanceof HTMLElement)fit.get(n.el)?.();},
    onMousedown:(e:MouseEvent)=>{
      if(!(e.target instanceof Element&&e.target.closest('select,[role="switch"]')))e.preventDefault();
    },
    onKeydown:(e:KeyboardEvent)=>{
      if(e.key==="Escape"&&!e.isComposing&&e.keyCode!==229){e.stopPropagation();m.close();}
    }},[
    h("div",{class:"mention-heading"},[h("strong",title),h("span",subtitle)]),
    m.filters&&choice(m.filters),
    m.status&&h("div",{class:"mention-status",role:"status"},m.status),
    h("div",{class:"mention-list",role:"listbox",id:m.id,"aria-label":cmd?(en?"Command candidates":"命令候选"):(en?"Reference candidates":"引用候选"),
      onVnodeMounted:n=>{if(n.el instanceof HTMLDivElement)m.mount(n.el);},
      onVnodeBeforeUnmount:()=>m.mount(null)},[
      ...m.groups.map(group=>section(m,group)),
      m.micro&&micro(m.micro),
      cmd&&!m.count&&h("div",{class:"mention-status",role:"status"},en?"No matching commands or extensions":"未找到匹配的命令或拓展，试试其他关键词"),
    ]),
    !!m.disabledCount&&h("div",{class:"mention-status"},[
      h("span",en?`${m.disabledCount} connector(s) disabled`:"另有 "+m.disabledCount+" 个连接器未启用"),
      small(en?"Manage extensions":"管理拓展",m.manage),
    ]),
    h("div",{class:"mention-footer"},[
      en?"↑↓ Select":"↑↓ 选择",
      h("span",cmd?(en?"Enter / Tab Select":"Enter / Tab 选择"):(en?"Enter / Tab Reference":"Enter / Tab 引用")),
      h("span",en?"Esc Close":"Esc 关闭"),
      m.query!==undefined&&h("span",{class:"mention-multi-tip"},en?"Ctrl + click to add more":"Ctrl + 单击连续引用"),
      m.query!==undefined&&m.count>0&&h("span",(m.index+1)+" / "+m.count),
      m.count>0&&h(OptionLens,{list:m.id,index:m.index,key:m.id}),
    ]),
  ]);
}
