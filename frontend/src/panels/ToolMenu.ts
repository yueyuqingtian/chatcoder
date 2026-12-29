/** 只消费活动面板桶给出的可执行项。导航、翻页、恢复焦点均为本地行为，
 *  不枚举磁盘，不自行装载或运行微应用。 */
import { defineComponent, h, nextTick, onMounted, ref, watch, type PropType, type VNode } from "vue";
import { NButton } from "naive-ui";
import { glyph } from "../design/glyph";
import { useEnglish } from "../theme";
import { icon, type Entry, type PanelTabView } from "./Hub";
import "./toolMenu.css";

export type AppListing={
  loaded:boolean;loading:boolean;
  entries:{key:string;name:string;version:string;pick():void}[];
  create():void;install():void;retry():void;
};
type Menu={active:boolean;dismiss():void;origin():HTMLElement|null};
export type TabChooser=Menu&{tabs:PanelTabView[];selected:string|null;activate(key:string):void};
export type ToolChooser=Menu&{tools:Entry[];listing:AppListing;recent:{key:string;label:string;pick():void}[];recentLabel:string};
type Item={
  key:string;label:string;desc?:string;icon?:VNode;active?:boolean;id?:string;run():void;
};
const keyItems='button[role="menuitem"]:not(:disabled)';
function focus(el:HTMLElement|undefined|null){
  if(!el?.isConnected||el.closest("[inert],[hidden]"))return;
  el.focus({preventScroll:true});el.scrollIntoView({block:"nearest",inline:"nearest"});
}
function shell<K extends Menu>(use:()=>K){
  const root=ref<HTMLElement>();
  // 兼容外壳保留退出动画。离场节点不能再次响应确认或在切会话后抢焦点。
  function initial(){
    const menu=use();
    const origin=menu.origin();
    const current=document.activeElement;
    if(!menu.active||!origin?.isConnected||current!==origin&&current!==document.body)return;
    const edge=origin.dataset.panelEdge;
    delete origin.dataset.panelEdge;
    const items=root.value?.querySelectorAll<HTMLElement>(keyItems);
    if(edge&&items?.length)focus(items[edge==="last"?items.length-1:0]);
    else focus(root.value?.querySelector<HTMLElement>('button.is-selected')??items?.[0]);
  }
  onMounted(initial);
  watch(()=>use().active,open=>{if(open)initial();},{flush:"post"});
  function keydown(e:KeyboardEvent){
    if(e.isComposing||e.keyCode===229||e.defaultPrevented||e.altKey||e.ctrlKey||e.metaKey)return;
    const menu=use();
    if(!menu.active)return;
    if(e.key==="Tab"){
      // 返回触发按钮后让浏览器继续按 Tab 顺序移动，不强制锁在菜单内。
      menu.dismiss();return;
    }
    if(!["ArrowUp","ArrowDown","Home","End"].includes(e.key))return;
    const nodes=Array.from(root.value?.querySelectorAll<HTMLElement>(keyItems)??[]);
    const n=nodes.length;
    if(!n)return;
    const index=nodes.indexOf(document.activeElement as HTMLElement);
    const next=e.key==="Home"?0:e.key==="End"?n-1:e.key==="ArrowDown"?(index+1)%n:index<=0?n-1:index-1;
    e.preventDefault();e.stopPropagation();focus(nodes[next]);
  }
  return (items:VNode[])=>h("div",{class:"wb-tool-menu",ref:root,inert:!use().active,onKeydown:keydown},items);
}
function row(item:Item,inMenu=true){
  return h(NButton,{key:item.key,attrType:"button",role:inMenu?"menuitem":undefined,
    "aria-label":item.label,"aria-description":item.desc,"aria-current":item.active?"true":undefined,
    "data-panel-key":item.id,class:["pop-item",item.active&&"is-selected"],quaternary:true,
    tabindex:inMenu?-1:0,size:"small",onClick:item.run,
  },{default:()=>[
    item.icon&&h("span",{class:"pop-item-icon","aria-hidden":"true"},[item.icon]),
    h("span",{class:"pop-item-main"},[
      h("span",{class:"pop-item-title"},item.label),
      item.desc&&h("span",{class:"pop-item-desc"},item.desc),
    ]),
    item.active&&h("span",{class:"pop-item-end","aria-hidden":"true"},[glyph("",14,"m5 12 4 4L19 6")]),
  ]});
}

export const AppRows=defineComponent({
  name:"ToolAppRows",
  props:{model:{type:Object as PropType<AppListing>,required:true},inMenu:Boolean},
  setup(p){
    const en=useEnglish();
    const page=ref(0),size=12;
    const root=ref<HTMLElement>();
    const t=(cn:string,eng:string)=>en.value?eng:cn;
    function action(label:string,run:()=>void,disabled=false){
      return h(NButton,{attrType:"button",role:p.inMenu?"menuitem":undefined,tabindex:p.inMenu?-1:0,
        size:"tiny",quaternary:true,disabled,onClick:run},{default:()=>label});
    }
    function jump(to:number){
      page.value=to;
      void nextTick(()=>focus(root.value?.querySelector<HTMLElement>(".pop-item")));
    }
    return ()=>{
      const s=p.model,total=Math.ceil(s.entries.length/size),i=Math.min(page.value,Math.max(0,total-1));
      const list=s.entries.slice(i*size,(i+1)*size).map(item=>row({
        key:item.key,label:item.name,desc:"v"+item.version,icon:icon("microapp",16),run:item.pick,
      },p.inMenu));
      if(total>1)list.push(h("div",{class:"wb-tool-pages"},[
        action(t("上一页","Previous"),()=>jump(i-1),i===0),h("span",{role:"status"},(i+1)+" / "+total),
        action(t("下一页","Next"),()=>jump(i+1),i===total-1),
      ]));
      if(!s.loaded&&s.loading)list.push(h("div",{class:"rp-apps-status",role:"status"},t("正在读取已装微应用","Reading installed apps…")));
      else if(!s.loaded||!s.entries.length){
        list.push(h("div",{class:"rp-apps-empty"},[
          h("span",s.loaded?t("还没有微应用","No apps installed"):t("清单没取到","App list unavailable")),
          h("span",{class:"rp-apps-empty-actions"},s.loaded?[
            action(t("让 AI 创建","Create with AI"),s.create),action(t("去拓展里安装","Browse extensions"),s.install),
          ]:[action(t("重试","Retry"),s.retry)]),
        ]));
      }
      return h("div",{class:"wb-tool-apps",ref:root},list);
    };
  },
});

export const TabMenu=defineComponent({
  name:"PanelTabMenu",
  props:{model:{type:Object as PropType<TabChooser>,required:true}},
  setup(p){
    const render=shell(()=>p.model);
    return ()=>render(p.model.tabs.map(tab=>row({
      key:tab.key,label:tab.title,icon:icon(tab.id,15),active:tab.key===p.model.selected,
      run:()=>{if(p.model.active)p.model.activate(tab.key);},
    })));
  },
});
export const AddMenu=defineComponent({
  name:"PanelAddMenu",
  props:{model:{type:Object as PropType<ToolChooser>,required:true}},
  setup(p){
    const render=shell(()=>p.model),en=useEnglish();
    return ()=>{
      const m=p.model;
      const nodes=m.tools.map(item=>row({id:item.id,key:item.id,label:item.title,desc:item.desc,icon:icon(item.id,16),
        run:()=>{if(m.active)item.onPick();}}));
      const group=(label:string)=>nodes.push(h("div",{class:"pop-sep",role:"separator"}),h("div",{class:"pop-label"},label));
      const count=m.listing.entries.length;
      group((en.value?"Apps":"微应用")+(m.listing.loaded&&count?" · "+count:""));
      nodes.push(h(AppRows,{model:m.listing,inMenu:true}));
      if(m.recent.length){
        group(m.recentLabel);
        for(const item of m.recent)nodes.push(row({key:"recent-"+item.key,label:item.label,
          icon:glyph("reload",14,"M3 4v6h6M3 10a9 9 0 1 1 2 8"),run:()=>{if(m.active)item.pick();}}));
      }
      return render(nodes);
    };
  },
});
