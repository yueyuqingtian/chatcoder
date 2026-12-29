import {defineComponent,h,type PropType} from "vue";
import {glyph,rowTip,type Glyph} from "../plugins/rowTip";
import "./variants.css";

type Tools={multi:boolean;grid:boolean;source:boolean;code:Glyph;large:Glyph;
  layout(grid:boolean):void;inspect():void;expand():void};
type Label={label:string;picked:boolean;select():void};
export type Tab=Label&{current:boolean;id:string};
type Choice={pick:boolean;single:boolean;mark:Glyph};
type Tabs=Choice&{title:string;tabs:Tab[]};
type Grid=Choice&Label&{large:Glyph;expand():void};

/** 方向键仅移动焦点，Enter / Space 再勾选；浏览选项不会意外更改多选结果。 */
function navigate(e:KeyboardEvent){
  if(e.isComposing||e.keyCode===229||e.altKey||e.ctrlKey||e.metaKey||e.shiftKey)return;
  if(!["Home","End","ArrowLeft","ArrowRight"].includes(e.key))return;
  const group=e.currentTarget as HTMLElement;
  const items=Array.from(group.querySelectorAll<HTMLButtonElement>('button[role="tab"]'));
  const current=items.indexOf(document.activeElement as HTMLButtonElement);
  if(current<0)return;
  e.preventDefault();
  e.stopPropagation();
  const last=items.length-1;
  const next=e.key==="Home"?0:e.key==="End"?last:
    (current+(e.key==="ArrowLeft"?-1:1)+items.length)%items.length;
  items[next].focus({preventScroll:true});
  items[next].scrollIntoView({inline:"nearest",block:"nearest"});
}

function mark(p:Choice,picked:boolean){
  return h("span",{class:["iui-pick-dot",{"is-radio":p.single}],"aria-hidden":"true"},
    picked?[glyph(p.mark)]:[]);
}

export const OptionTabs=defineComponent({
  name:"OptionTabs",
  props:{view:{type:Object as PropType<Tabs>,required:true}},
  setup(props){
    const {help,overlay}=rowTip(()=>false);
    return ()=>{
      const v=props.view;
      return [
        h("div",{class:"iui-tab-list wb-iui-options",role:"tablist","aria-label":v.title,
          "data-extra":"variants",onKeydown:navigate},
        v.tabs.map(t=>h("button",{
          type:"button",key:t.id,role:"tab","aria-selected":t.current,tabindex:t.current?0:-1,
          "aria-label":t.label,"aria-description":v.pick?(t.picked?"已选用":"未选用"):undefined,
          class:["iui-variant-pill",{"is-viewing":t.current,"is-picked":t.picked}],
          ...help(t.label),onClick:t.select,
        },[v.pick&&mark(v,t.picked),h("span",{class:"wb-iui-option-text"},t.label)]))),
        overlay(),
      ];
    };
  },
});

export const VariantTools=defineComponent({
  name:"VariantTools",
  props:{view:{type:Object as PropType<Tools>,required:true}},
  setup(props){
    const {help,overlay}=rowTip(()=>false);
    return ()=>{
      const p=props.view;
      const source=p.source?"收起源码":"查看源码";
      return h("div",{class:["iui-eyebrow-tools wb-iui-tools",{"is-always":p.multi}],"data-extra":"layout"},[
        p.multi&&h("div",{class:"iui-seg",role:"tablist","aria-label":"版式排列方式",onKeydown:navigate},
          [false,true].map(grid=>h("button",{
            type:"button",role:"tab",class:["iui-seg-btn",{"is-active":p.grid===grid}],
            tabindex:p.grid===grid?0:-1,"aria-selected":p.grid===grid,onClick:()=>p.layout(grid),
          },grid?"并排":"单览"))),
        h("button",{type:"button",class:["md-code-action-btn",{"is-active":p.source}],
          "aria-label":source,"aria-expanded":p.source,...help(source),onClick:p.inspect},[glyph(p.code)]),
        h("button",{type:"button",class:"md-code-action-btn","aria-label":"大窗查看",
          ...help("大窗查看"),onClick:p.expand},[glyph(p.large)]),
        overlay(),
      ]);
    };
  },
});

export const GridPick=defineComponent({
  name:"GridPick",
  props:{view:{type:Object as PropType<Grid>,required:true}},
  setup(props){
    const {help,overlay}=rowTip(()=>false);
    return ()=>{
      const p=props.view;
      const label=h("span",{class:"iui-grid-pick-label"},p.label);
      return h("div",{class:"iui-grid-head wb-grid-choice","data-extra":"grid-pick"},[
        p.pick?h("button",{
          type:"button",class:["iui-grid-pick",{"is-checked":p.picked}],
          "aria-pressed":p.picked,...help(p.label),onClick:p.select,
        },[mark(p,p.picked),label]):label,
        h("button",{type:"button",class:"md-code-action-btn","aria-label":"大窗查看 "+p.label,
          ...help("大窗查看此版式"),onClick:p.expand},[glyph(p.large)]),
        overlay(),
      ]);
    };
  },
});
