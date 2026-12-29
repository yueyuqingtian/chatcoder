/** 右栏空态管理：有审核槽项时才显示“管理”；加号入口永远保留全集。 */
import { defineComponent,h,nextTick,onBeforeUnmount,ref,shallowRef,type PropType,type VNode } from "vue";
import { NButton } from "naive-ui";
import { useEnglish } from "../theme";
import { glyph } from "../design/glyph";
import { GUIDE_ACTIONS,RIGHT_MODULE,guideOutlet,guideProps,preferenceKey,readPreferences,visibleGuide,
  reorderGuide,type GuideAction,type GuideProps,type Preferences } from "../core/guideActions";
import type { Launcher } from "./Hub";
import "./guide.css";

type Renderer=(p:GuideProps)=>VNode;
const GuideList=defineComponent({
  name:"RightGuideList",
  props:{model:{type:Object as PropType<GuideProps>,required:true}},
  setup(p){
    const en=useEnglish();
    return ()=>h("div",{class:"wb-guide-list"},p.model.entries.map(item=>{
      const label=(en.value?"Pin ":"固定 ")+item.label;
      const text=item.pinned?(en.value?"Pinned":"已固定"):(en.value?"Pin":"固定");
      return h("div",{class:"wb-guide-row",key:item.id},[
        h(NButton,{quaternary:true,size:"small","aria-label":(en.value?"Open ":"打开 ")+item.label,
          class:"wb-guide-open",onClick:()=>p.model.onOpen(item.id)},{default:()=>item.label}),
        h(NButton,{size:"small",quaternary:true,"aria-pressed":item.pinned,"aria-label":label,
          class:"wb-guide-pin",onClick:()=>p.model.onPinnedChange(item.id,!item.pinned)},{
            default:()=>[item.pinned&&glyph("check",14),text],
          }),
      ]);
    }));
  },
});

const standard:GuideAction<Renderer>={
  id:"chatcoder.manage-guide",
  manifest:{name:"@chatcoder/guide-actions",exports:{"./client":"./client.js"},
    dsh:{client:{platform:"web",inject:[RIGHT_MODULE]}}},
  factory:()=>({inject:["slots"],apply({slots}){
    slots.inject(GUIDE_ACTIONS,()=>slots.register({name:GUIDE_ACTIONS,id:"chatcoder.manage-guide",order:100},
      model=>h(GuideList,{model})));
  }}),
};
const outlet=guideOutlet([standard]);
if(import.meta.hot)import.meta.hot.dispose(outlet.dispose);
type Draw=(p:Launcher)=>VNode[];

export const Guide=defineComponent({
  name:"RightGuide",
  props:{launcher:{type:Object as PropType<Launcher>,required:true},draw:{type:Function as PropType<Draw>,required:true}},
  setup(p){
    const en=useEnglish(),actions=shallowRef(outlet.rows());
    const t=(cn:string,eng:string)=>en.value?eng:cn;
    const hint=ref(""),open=ref(false);
    const anchor=ref<HTMLElement>(),panel=ref<HTMLElement>();
    const prefs=shallowRef<Preferences>(readPreferences(null));
    let ticket=0,lastChanged="";
    try{prefs.value=readPreferences(localStorage.getItem(preferenceKey));}catch{/* 不可写存储仍可在当前页使用。 */}
    function save(next:Preferences,id:string){
      lastChanged=id;
      prefs.value=next;hint.value="";
      try{localStorage.setItem(preferenceKey,JSON.stringify(next));}
      catch{hint.value=t("仅本次生效","This visit only");}
    }
    function focusCard(id:string){
      const host=anchor.value?.closest(".rp-launch-inner");
      const items=host?.querySelectorAll<HTMLElement>(".rp-launch-tile[data-panel-key]");
      const item=items&&Array.from(items).find(button=>button.dataset.panelKey===id);
      const target=item??anchor.value?.querySelector<HTMLElement>("button");
      if(target?.isConnected&&!target.closest("[inert]"))target.focus();
    }
    function exit(toCard=false){
      if(!open.value)return;
      open.value=false;ticket++;
      const id=toCard?lastChanged:"";
      void nextTick(()=>focusCard(id));
    }
    function toggle(){
      if(open.value){exit(true);return;}
      if(p.launcher.open)p.launcher.toggle();
      lastChanged="";open.value=true;
      void nextTick(()=>panel.value?.querySelector<HTMLElement>(".wb-guide-pin")?.focus());
    }
    function menuKey(e:KeyboardEvent){
      if(e.isComposing||e.keyCode===229||e.defaultPrevented||e.altKey||e.ctrlKey||e.metaKey)return;
      if(e.key==="Escape"){e.preventDefault();e.stopPropagation();exit();return;}
      if(!["ArrowUp","ArrowDown","Home","End"].includes(e.key))return;
      const current=e.target as Element;
      const selector=current.closest(".wb-guide-pin")?".wb-guide-pin":".wb-guide-open";
      const list=Array.from(panel.value?.querySelectorAll<HTMLElement>(selector)??[]);
      const pos=list.indexOf(current as HTMLElement);
      if(pos<0)return;
      const next=e.key==="Home"?0:e.key==="End"?list.length-1:
        (pos+(e.key==="ArrowUp"?-1:1)+list.length)%list.length;
      e.preventDefault();e.stopPropagation();list[next].focus();
    }

    function sortKey(e:KeyboardEvent,id:string){
      if(e.isComposing||e.keyCode===229||e.defaultPrevented||!e.altKey||e.ctrlKey||e.metaKey||e.shiftKey)return;
      if(e.key!=="ArrowUp"&&e.key!=="ArrowDown")return;
      const next=reorderGuide(p.launcher.entries,prefs.value,id,e.key==="ArrowUp"?-1:1);
      if(!p.launcher.entries.some(x=>x.id===id&&id!=="files"))return;
      e.preventDefault();e.stopPropagation();
      if(next===prefs.value)return;
      save(next,id);
      const result=visibleGuide(p.launcher.entries,next);
      const current=result.findIndex(x=>x.id===id);
      const title=result[current]?.title??"";
      if(!hint.value)hint.value=t(title+" 已移至第 "+(current+1)+" 项",title+" moved to position "+(current+1));
      void nextTick(()=>focusCard(id));
    }
    const unsub=outlet.subscribe(()=>{
      actions.value=outlet.rows();
      if(!actions.value.length)exit();
    });
    onBeforeUnmount(()=>{ticket++;unsub();});
    return ()=>{
      const controls=actions.value.length>0;
      const items=controls?visibleGuide(p.launcher.entries,prefs.value):p.launcher.entries;
      const revision=++ticket;
      const props=guideProps(()=>p.launcher.entries,prefs.value,save,()=>exit(),()=>revision===ticket&&open.value);
      const manage=()=>h("span",{ref:anchor,class:"wb-guide-control"},[
        h(NButton,{size:"tiny",quaternary:true,"aria-label":open.value?t("完成管理","Finish editing"):t("管理快捷入口","Manage shortcuts"),
          "aria-expanded":open.value,onClick:toggle},{default:()=>open.value?t("完成","Done"):t("管理","Edit")}),
      ]);
      const body=()=>h("div",{ref:panel,class:"wb-guide-panel",role:"group","aria-label":t("快捷入口","Shortcuts"),
        onKeydown:menuKey},[
        h("div",{"data-slot":GUIDE_ACTIONS},actions.value.map(action=>
          h("div",{key:action.id,"data-slot-item":""},[action.view(props)]))),
        h("div",{class:"wb-guide-end"},[
          h("p",t("在目录中按 Alt + ↑ / ↓ 调序，文件位置固定。","Move shortcuts with Alt + ↑ / ↓. Files stay fixed.")),
          h(NButton,{size:"small",quaternary:true,onClick:()=>save(readPreferences(null),"")},
            {default:()=>t("恢复默认","Reset")}),
        ]),
      ]);
      return p.draw({...p.launcher,entries:items,manage:controls?manage:undefined,editor:open.value&&controls?body:undefined,
        receipt:hint.value,move:controls?sortKey:undefined});
    };
  },
});
