import { h, Transition, type VNodeChild } from "vue";
import "./disclosure.css";

/** 受控快照在父级更新时必须重新创建内容，不能把含有快照的插槽缓存成静态块。 */
export function fold(show:boolean,render:()=>VNodeChild){
  return h(Transition,{name:"wb-fold",
    onBeforeLeave:(el:Element)=>{el.setAttribute("inert","");el.setAttribute("aria-hidden","true");},
    onBeforeEnter:(el:Element)=>{el.removeAttribute("inert");el.removeAttribute("aria-hidden");}},
    {default:()=>show?h("div",{class:"wb-fold"},[h("div",{class:"wb-fold-inner"},[render()])]):null});
}
