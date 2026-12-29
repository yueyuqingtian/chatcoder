import GitDiffMount from "../../features/inspector/GitDiffMount.vue";
import { defineComponent,h,ref,type VNodeChild } from "vue";
import { NButton,NDropdown,NInput } from "naive-ui";
import { passiveTip } from "../../design/passiveTip";
import { glyph } from "../../design/glyph";
import type { GitPort,Counts } from "./contract";

export const dot="M4 12h.3m7.5 0h.3m7.5 0h.3";
export const plus="M5 12h14M12 5v14";
export const remove="M3 6h18m-15 0 1 15h10l1-15M9 6V3h6v3M10 10v7m4 0v-7";
export const refresh="M4.2 9a8 8 0 1 1-.1 5M4 3v6h6";
export const external="M13 4h7v7M20 4 9 15M9 5H4v15h15v-5";
export const tip=passiveTip("top",420,"min(440px,86vw)");
export function act(label:string,use:()=>void,disabled=false,primary=false,busy=false,pressed?:boolean){
  return h(NButton,{size:"tiny",disabled,loading:busy,type:primary?"primary":"default",quaternary:!primary,
    "aria-pressed":pressed,onClick:use},{default:()=>label});
}
export function tool(label:string,d:string,use:()=>void,disabled=false,note=label,busy=false,pressed?:boolean){
  return tip(note,()=>h(NButton,{quaternary:true,disabled,circle:true,"aria-label":label,"aria-pressed":pressed,
    size:"tiny",loading:busy,onClick:use},{default:()=>glyph("",14,d)}));
}
type Item={label:string;use:()=>void;disabled?:boolean;danger?:boolean};
export function menu(label:string,items:Item[],disabled=false){
  return h(NDropdown,{trigger:"click",placement:"bottom-end",disabled,
    options:items.map(({label,disabled,danger},key)=>({key,label:danger?()=>h("span",{style:{color:"var(--danger,var(--error))"}},label):label,disabled})),onSelect:(k:number)=>items[k]?.use()},
    {default:()=>h(NButton,{size:"tiny",quaternary:true,circle:true,"aria-label":label,"aria-haspopup":"menu",disabled},
      {default:()=>glyph("",16,dot)})});
}
export function input(label:string,placeholder:string,value:string,set:(text:string)=>void){
  return h(NInput,{size:"small",clearable:true,value,placeholder,inputProps:{"aria-label":label,spellcheck:false},
    onUpdateValue:set},{prefix:()=>glyph("search",14)});
}
export function note(message:string){
  return h("div",{class:"gp-diff-note",role:"status"},message);
}
export function count(c:Counts){
  return c.additions==null?"二进制":[h("span",{class:"gp-up"},"+"+c.additions), " ",h("span",{class:"gp-down"},"−"+c.deletions)];
}
export function stamp(p:GitPort,date:string){
  return tip(p.date(date),()=>h("time",{class:"gp-hist-when",datetime:date},p.ago(date)));
}
export function diff(p:GitPort,id:string){
  return h(GitDiffMount,{key:id,p});
}

/** 列表按区独立展开，不让上万条文件或分支在一次提交中全部生成视图。 */
const Window=defineComponent({
  name:"GitListWindow",
  props:{total:{type:Number,required:true},active:{type:Number,default:-1}},
  setup(props,{slots}){
    const take=ref(64);
    return ()=>{
      const n=Math.min(props.total,take.value);
      const pin=props.active>=n&&props.active<props.total,remaining=props.total-n-Number(pin);
      return [slots.default?.(n),remaining>0&&h("div",{class:"wb-git-more"},[
        act("再显示 "+Math.min(remaining,64)+" 项 · 剩余 "+remaining,()=>{take.value=n+64;}),
      ]),pin&&slots.pinned?.()];
    };
  },
});
export function windowed<T>(key:string,rows:T[],view:(row:T)=>VNodeChild,active=-1){
  return h(Window,{key,total:rows.length,active},{default:(n:number)=>rows.slice(0,n).map(view),pinned:()=>view(rows[active])});
}
