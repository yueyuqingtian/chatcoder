import { h,type VNodeChild } from "vue";
import { NButton,NSlider,NSwitch } from "naive-ui";
import "./settingRows.css";

export function action(label:string,run:()=>void,disabled=false,primary=false){
  return h(NButton,{size:"small",disabled,onClick:run,type:primary?"primary":"default"},{default:()=>label});
}
export function row(label:string,note:string,...items:VNodeChild[]){
  return h("div",{class:"wb-setting-row"},[
    h("div",[h("strong",label),note&&h("p",note)]),h("div",{class:"wb-setting-actions"},items),
  ]);
}
export function choice<T extends string>(label:string,current:T,items:[T,string][],set:(v:T)=>void){
  return h("div",{class:"wb-setting-actions",role:"group","aria-label":label},
    items.map(([value,text])=>h(NButton,{size:"small",type:current===value?"primary":"default",
      "aria-pressed":current===value,onClick:()=>{if(current!==value)set(value);}},
      {default:()=>text})));
}
export function toggle(label:string,value:boolean,set:(v:boolean)=>void,disabled=false){
  return h(NSwitch,{value,disabled,"aria-label":label,"aria-disabled":disabled?"true":undefined,onUpdateValue:set});
}
export function range(label:string,values:number[],index:number,set:(v:number)=>void,display:string){
  return h("div",{class:"wb-setting-range"},[h(NSlider,{min:0,max:values.length-1,step:1,tooltip:false,
    value:index,"aria-label":label,"aria-valuetext":display,
    onUpdateValue:(v:number|number[])=>{if(typeof v==="number"&&v in values)set(values[v]);}}),h("output",display)]);
}
export function group(title:string,...items:VNodeChild[]){
  return h("section",{class:"wb-setting-group","aria-label":title},[h("h3",title),...items]);
}
