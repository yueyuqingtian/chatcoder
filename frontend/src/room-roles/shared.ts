import {h,type VNode} from "vue";
import {NButton} from "naive-ui";
import {glyph,type Glyph} from "../plugins/rowTip";
import "./roles.css";

export type SymbolName="plus"|"edit"|"delete"|"highlight"|"reload"|"setting"|"branches"|
  "robot"|"team"|"checkCircle"|"loading"|"clockCircle"|"right";
export type Logos={symbol(name:SymbolName,size:number):Glyph;avatar(spot:string,id:string,size:number):VNode};
export type Role={key:string;name:string;tone:string;color:string;
  description:string;responsibilities:string;canPlan:boolean;builtIn:boolean};

export function badge(text:string,tone:string,size="xs",color?:string){
  return h("span",{class:["ui-badge bd-soft","bd-"+size,"bd-"+tone,{"co-role-badge":!!color}],
    "data-color":color},text);
}
export function roleLabel(r:Role,size="xs"){
  return badge(r.name,r.tone,size,r.color||"neutral");
}

export function action(icon:Glyph,label:string,click:()=>void,disabled=false,danger=false){
  return h(NButton,{size:"tiny",quaternary:true,disabled,onClick:click,"aria-label":label,
      type:danger?"error":"default",class:"wb-room-icon"},{default:()=>glyph(icon)});
}
