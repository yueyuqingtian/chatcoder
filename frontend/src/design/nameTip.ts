import { defineComponent, h, ref, type PropType, type VNode } from "vue";
import { NTooltip } from "naive-ui";

type Trigger=(onFocus:(e:FocusEvent)=>void,onBlur:()=>void)=>VNode;

/** Naive 直接调用触发器上的事件，使用单个函数，不让 Vue 合并为 handler 数组。 */
const NameTip=defineComponent({
  name:"NameTip",
  props:{text:{type:String,required:true},trigger:{type:Function as PropType<Trigger>,required:true}},
  setup(props){
    const pointer=ref(false),focus=ref(false);
    function onFocus(e:FocusEvent){
      const target=e.currentTarget as HTMLElement;
      if(!target.matches(":focus-visible"))return;
      const glyphs=target.querySelectorAll<HTMLElement>(".pop-item-title,.cc-model-tags,.n-tag__content");
      focus.value=Array.from(glyphs).some(el=>el.scrollWidth>el.clientWidth+1);
    }
    return ()=>h(NTooltip,{
      delay:480,show:focus.value||pointer.value,
      onUpdateShow:(v:boolean)=>{pointer.value=v;},
      style:{maxWidth:"min(400px,80vw)",overflowWrap:"anywhere"},
    },{
      default:()=>props.text,
      trigger:()=>props.trigger(onFocus,()=>{focus.value=false;}),
    });
  },
});
export function nameTip(text:string,trigger:Trigger){
  return h(NameTip,{text,trigger});
}
