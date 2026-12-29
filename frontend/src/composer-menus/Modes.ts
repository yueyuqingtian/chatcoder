import { h,type VNodeChild } from "vue";
import { glyph } from "../design/glyph";

export type Kind="connector"|"plugin"|"skill";
export type Option={key:string;label:string;description:string;danger?:boolean;kbd?:string;pick():void};
const icons:Record<string,string>={
  agent:"subagents",plan:"rules",readonly:"memory",workflow:"workflows",goal:"scheduled",
  ask:"policy",auto:"general",full:"policy",plugin:"extensions",skill:"skills",connector:"connector",
};
export const icon=(name:string,size=16)=>glyph(icons[name]||"policy",size);

function item(label:string,detail:string):VNodeChild{
  return h("span",{class:"pop-item-main"},[
    h("span",{class:"pop-item-title"},label),
    h("span",{class:"pop-item-desc"},detail),
  ]);
}

export function modes(title:string,rows:Option[],value:string,leave?:()=>void){
  return [
    h("div",{class:"pop-label"},title),
    rows.map(row=>{
      const selected=row.key===value;
      return h("button",{key:row.key,type:"button",role:"menuitemradio","aria-checked":selected,
        class:["pop-item",leave&&"cc-mode-item",selected&&"is-selected",row.danger&&"is-danger"],
        onClick:row.pick,onMouseenter:leave},[
        h("span",{class:"pop-item-icon is-glyph"},[icon(row.key)]),
        item(row.label,row.description),
        h("span",{class:"pop-item-end"},[
          !selected&&row.kbd&&h("kbd",{class:"pop-kbd"},row.kbd),
          selected&&h("span",{class:"pop-item-check"},[glyph("check",14)]),
        ]),
      ]);
    }),
  ];
}

export function opener(kind:Kind,title:string,count:number,open:boolean,toggle:(el:HTMLButtonElement,force:boolean)=>void){
  return h("button",{type:"button",role:"menuitem","aria-haspopup":"dialog","aria-expanded":open,
    class:["pop-item",open&&"is-hl"],
    onClick:(e:MouseEvent)=>toggle(e.currentTarget as HTMLButtonElement,false),
    onKeydown:(e:KeyboardEvent)=>{
      if(e.key==="ArrowRight"&&!e.isComposing&&e.keyCode!==229){
        e.preventDefault();e.stopPropagation();toggle(e.currentTarget as HTMLButtonElement,true);
      }
    }},[
    h("span",{class:"pop-item-icon"},[icon(kind)]),h("span",{class:"pop-item-title"},title),
    h("span",{class:"pop-item-end"},[
      count>0&&h("span",{class:"cc-ext-count"},count),
      glyph("",14,"m9 5 7 7-7 7"),
    ]),
  ]);
}
