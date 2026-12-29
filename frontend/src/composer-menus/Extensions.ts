import DadaEmpty from "../design/DadaEmpty.vue";
import { computed,defineComponent,h,nextTick,onBeforeUnmount,onMounted,ref,watch,type PropType } from "vue";
import { NTooltip } from "naive-ui";
import { icon,type Kind } from "./Modes";
import { glyph } from "../design/glyph";
import { iconURL } from "../core/inventory";
import { OptionLens } from "../design/optionLens";
import "./floats.css";

type Item={key:string;name:string;desc:string;iconUrl?:string};
export type ExtensionView={
  id:string;kind:Kind;title:string;empty:string;items:Item[];
  pick(item:Item):void;close():void;manage():void;explore():void;
};

function hit(it:Item,q:string){
  if(!q||(it.name+" "+it.desc).toLowerCase().includes(q))return true;
  const text=it.name.toLowerCase();
  let i=0;
  for(let j=0;j<text.length&&i<q.length;j++)if(text[j]===q[i])i++;
  return i===q.length;
}
const Mark=defineComponent({
  props:{url:String,kind:{type:String as PropType<Kind>,required:true}},
  setup(p){
    const error=ref(false);
    return ()=>!p.url||error.value?h("span",{class:"cc-ext-glyph"},[icon(p.kind,15)]):
      h("img",{class:"cc-ext-img",src:p.url,alt:"",loading:"lazy",referrerpolicy:"no-referrer",onError:()=>{error.value=true;}});
  },
});

export const Extensions=defineComponent({
  name:"ComposerExtensions",
  props:{view:{type:Object as PropType<ExtensionView>,required:true}},
  setup(p){
    const query=ref(""),index=ref(0),input=ref<HTMLInputElement>(),list=ref<HTMLDivElement>(),tray=ref<HTMLDivElement>();
    const first=ref(0),limit=ref(18);
    const rows=computed(()=>{
      const key=query.value.trim().toLocaleLowerCase();
      return key?p.view.items.filter(item=>hit(item,key)):p.view.items;
    });
    const selected=computed(()=>Math.max(0,Math.min(rows.value.length-1,index.value)));
    let tick=0,focus=0,composing=false,observer:ResizeObserver|undefined;
    function measure(){
      if(!tray.value||!list.value||!rows.value.length)return;
      const step=tray.value.getBoundingClientRect().height/rows.value.length;
      if(step<=0)return;
      first.value=Math.max(0,Math.floor(list.value.scrollTop/step)-5);
      limit.value=Math.max(12,Math.ceil(list.value.clientHeight/step)+10);
    }
    function schedule(){if(!tick)tick=requestAnimationFrame(()=>{tick=0;measure();});}
    onMounted(()=>{
      focus=window.setTimeout(()=>input.value?.focus({preventScroll:true}),30);
      observer=new ResizeObserver(schedule);
      if(list.value)observer.observe(list.value);
      if(tray.value)observer.observe(tray.value);
      measure();
    });
    onBeforeUnmount(()=>{observer?.disconnect();cancelAnimationFrame(tick);window.clearTimeout(focus);});
    watch(query,()=>{index.value=0;first.value=0;if(list.value)list.value.scrollTop=0;});
    function navigate(e:KeyboardEvent){
      if(composing||e.isComposing||e.keyCode===229)return;
      if(e.key==="Enter"){
        e.preventDefault();
        const item=rows.value[selected.value];
        if(item)p.view.pick(item);
      }else if(e.key==="ArrowLeft"&&!query.value){
        e.preventDefault();p.view.close();
      }else if(e.key==="ArrowDown"||e.key==="ArrowUp"){
        e.preventDefault();
        index.value=Math.max(0,Math.min(rows.value.length-1,selected.value+(e.key==="ArrowDown"?1:-1)));
        void nextTick(()=>{
          const root=list.value,node=root?.querySelector<HTMLElement>('[aria-selected="true"]');
          if(!root||!node)return;
          const a=root.getBoundingClientRect(),b=node.getBoundingClientRect();
          if(b.top<a.top)root.scrollTop-=a.top-b.top;
          else if(b.bottom>a.bottom)root.scrollTop+=b.bottom-a.bottom;
        });
      }
    }
    function row(i:number){
      const v=p.view,item=rows.value[i],isActive=selected.value===i;
      const url=iconURL(item.iconUrl);
      return h("div",{key:item.key+":"+i,class:"wb-ext-offset",role:"presentation",style:{top:"calc("+i+" * var(--ext-step))"}},[
        h(NTooltip,{delay:480,style:{maxWidth:"min(430px,82vw)",overflowWrap:"anywhere",whiteSpace:"pre-wrap"}},{
          default:()=>item.name+(item.desc?"\n"+item.desc:""),
          trigger:()=>h("button",{type:"button",role:"option",tabindex:-1,"aria-selected":isActive,id:v.id+"-"+i,
            "aria-posinset":i+1,"aria-setsize":rows.value.length,class:["pop-item cc-ext-item",isActive&&"is-hl"],
            onMousemove:()=>{index.value=i;},onMousedown:(e:MouseEvent)=>e.preventDefault(),onClick:()=>v.pick(item)},[
            h("span",{class:"pop-item-icon"},[h(Mark,{key:url,url,kind:v.kind})]),
            h("span",{class:"cc-ext-name"},item.name),item.desc&&h("span",{class:"pop-item-inline-desc"},item.desc),
          ]),
        }),
      ]);
    }
    function footer(label:string,click:()=>void,iconName:string){
      return h("button",{type:"button",class:"pop-item",onClick:click},[
        h("span",{class:"pop-item-icon"},[glyph(iconName,15)]),h("span",{class:"pop-item-title"},label),
      ]);
    }
    return ()=>{
      const v=p.view,length=rows.value.length;
      const start=Math.min(first.value,Math.max(0,length-limit.value));
      const visible=Array.from({length:Math.min(length,limit.value)},(_,i)=>start+i);
      if(length&&!visible.includes(selected.value))visible.push(selected.value);
      return [
        h("div",{class:"pop-search"},[glyph("search",14),h("input",{ref:input,role:"combobox",value:query.value,
          placeholder:"搜索"+v.title,"aria-label":"搜索"+v.title,"aria-controls":v.id,"aria-expanded":true,
          "aria-activedescendant":length?v.id+"-"+selected.value:undefined,
          onInput:(e:Event)=>{query.value=(e.target as HTMLInputElement).value;},
          onCompositionstart:()=>{composing=true;},onCompositionend:()=>{composing=false;},onKeydown:navigate}),
          length>0&&h(OptionLens,{list:v.id,index:selected.value,key:v.id})]),
        h("div",{ref:list,class:"pop-scroll cc-ext-list wb-ext-list",id:v.id,role:"listbox","aria-label":v.title,onScroll:schedule},[
          h("div",{ref:tray,role:"presentation",class:"wb-ext-tray",style:{height:"calc("+length+" * var(--ext-step))"}},
            visible.map(row)),
          !length&&h(DadaEmpty,{size:"sm",heading:!v.items.length?v.empty:"没有匹配「"+query.value+"」的"+v.title}),
        ]),
        h("div",{class:"pop-sep"}),
        footer("管理"+v.title,v.manage,"general"),
        footer("探索更多"+v.title,v.explore,"extensions"),
      ];
    };
  },
});
