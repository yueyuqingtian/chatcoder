import { h,type VNodeChild } from "vue";
import { NButton,NTooltip } from "naive-ui";
import { glyph } from "../design/glyph";
import "./notices.css";

export type Failure={
  heading:string;summary:string;detail?:string|null;hint?:string;
  retry?:()=>void;retryLabel:string;dismiss?:()=>void;
  expanded:boolean;toggle():void;copied:boolean;copy():void;copyError:boolean;
};
function icon(label:string,art:()=>VNodeChild,use:()=>void){
  return h(NTooltip,{delay:420},{default:()=>label,trigger:()=>h(NButton,{size:"tiny",circle:true,quaternary:true,
    "aria-label":label,onClick:use},{default:art})});
}
export function failure(v:Failure){
  const en=typeof document!=="undefined" && document.documentElement.dataset.lang==="en";
  const label=v.copied?(en?"Copied":"已复制"):(en?"Copy error":"复制报错");
  // 只折叠宿主的这对默认词。不要改写实际原因、详情或复制内容。
  const empty=v.heading==="任务执行出错" && v.summary==="任务执行失败" && !v.detail && !v.hint;
  const title=empty?(en?"Task failed":"任务执行失败"):
    en && v.heading==="任务执行出错"?"Task failed":v.heading;
  const retry=en && v.retryLabel==="重试"?"Retry":v.retryLabel;
  return [
    h("div",{class:"err-head"},[
      h("span",{class:"err-icon","aria-hidden":true},[glyph("",16,"M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM12 7v6m0 4v.1")]),
      h("div",{class:"err-text"},[
        h("div",{class:"err-title"},title),!empty&&h("div",{class:"err-summary"},v.summary),
        v.hint&&h("div",{class:"err-hint"},v.hint),
        v.copyError&&h("span",{class:"err-hint",role:"status"},en?"Couldn’t copy. Select the text and copy it manually.":"无法复制，请选择文字后手动复制。"),
      ]),
      h("div",{class:"err-actions"},[
        v.detail&&h(NButton,{size:"tiny",quaternary:true,"aria-expanded":v.expanded,onClick:v.toggle},{
          default:()=>[en?"Details":"详情",glyph("",12,v.expanded?"m5 15 7-7 7 7":"m5 9 7 7 7-7")],
        }),
        icon(label,()=>v.copied?glyph("check",14):glyph("",14,"M8 8h12v13H8zM15 5V3H3v12h2"),v.copy),
        v.retry&&h(NButton,{size:"tiny",quaternary:true,class:"err-retry",onClick:v.retry},{default:()=>retry}),
        v.dismiss&&icon(en?"Close":"关闭",()=>glyph("",14,"m6 6 12 12M6 18 18 6"),v.dismiss),
      ]),
    ]),
    v.detail&&v.expanded&&h("div",{class:"err-detail",tabindex:0,role:"region","aria-label":en?"Error details":"错误详情"},v.detail),
  ];
}

export type Proposal={
  title:string;summary?:string|null;steps:string[];limit:number;expanded:boolean;
  toggle():void;busy:boolean;locked:boolean;error:string|null;accept():void;cancel():void;
};
export function proposal(v:Proposal){
  const more=v.steps.length-v.limit;
  function list(start:number,end:number){
    return h("ul",{class:["sg-steps",start>0&&"sg-steps-rest"]},v.steps.slice(start,end).map((text,i)=>
      h("li",{key:start+i},[h("span",{class:"sg-step-idx"},i+1+start),h("span",{class:"sg-step-text"},text)])));
  }
  return [
    h("div",{class:"sg-body"},[
      h("div",{class:"sg-title"},[h("span",{class:"sg-kicker"},"下一步"),v.title]),
      v.summary&&h("div",{class:"sg-summary"},v.summary),
      v.steps.length>0&&h("div",{class:"sg-steps-wrap"},[
        list(0,v.limit),more>0&&v.expanded&&list(v.limit,v.steps.length),
      ]),
      more>0&&h("button",{type:"button",class:"sg-steps-more",onClick:v.toggle,"aria-expanded":v.expanded},[
        glyph("",12,v.expanded?"m5 15 7-7 7 7":"m5 9 7 7 7-7"),
        h("span",v.expanded?"收起步骤":"还有 "+more+" 步"),
      ]),
      v.error&&h("div",{role:"alert",class:"sg-error"},v.error),
    ]),
    h("div",{class:"sg-actions"},[
      h(NButton,{size:"small",type:"primary",disabled:v.locked||v.busy,loading:v.busy,onClick:v.accept},
        {default:()=>[glyph("desktop",13),"开始执行"]}),
      h(NButton,{size:"small",quaternary:true,disabled:v.busy,onClick:v.cancel},{default:()=>"取消"}),
      v.busy&&h("span",{class:"sg-busy",role:"status"},"正在开始执行…"),
    ]),
  ];
}
