/** 宿主只投影名称、动作和可展开的只读差异。路径不作为唯一键，冲突项不传内容。 */
import { computed,defineComponent,h,nextTick,ref,shallowRef,watch,type Component,type PropType } from "vue";
import { NButton } from "naive-ui";
import { glyph } from "../design/glyph";
import type { DiffRow } from "../core/rollbackRows";
import { pageRail } from "./undoPages";
import "./undoReview.css";

export type ReviewRow={
  id:number;name:string;dir:string;
  action:"restore"|"delete";
  reason?:string;
  read?:()=>readonly DiffRow[];
};
type Section={kept:boolean;files:ReviewRow[];label:string};
export type ReviewModel={
  rows:ReviewRow[];
  showAction:boolean;
  fileIcon:string;
  difference:Component;
};
const FILES=24;
const LINES=96;

export const ReviewDiff=defineComponent({
  name:"ReviewDiff",
  props:{rows:{type:Array as PropType<readonly DiffRow[]>,required:true}},
  setup(p){
    const page=ref(0);
    const body=shallowRef<HTMLElement>();
    function reset(){
      void nextTick(()=>{body.value?.scrollTo({top:0,left:0,behavior:"instant"});});
    }
    return ()=>{
      const offset=page.value*LINES;
      const pageRows=p.rows.slice(offset,offset+LINES);
      return h("div",{class:"rc-diff"},[
        pageRail(page,p.rows.length,LINES,"差异",reset),
        h("div",{class:"rc-diff-body",ref:body,role:"region","aria-label":"文件差异",tabindex:0},
          pageRows.map((row,i)=>h("div",{key:i+offset,class:["rc-line",row.type]},[
            h("span",{class:"rc-line-sign"},row.type==="del"?"-":row.type==="add"?"+":" "),
            h("span",{class:"rc-line-text"},row.line||" "),
          ]))),
      ]);
    };
  },
});

export const ReviewFiles=defineComponent({
  name:"ReviewFiles",
  props:{model:{type:Object as PropType<ReviewModel>,required:true}},
  setup(p){
    const selected=shallowRef<{file:ReviewRow;rows:readonly DiffRow[]}|null>(null);
    const keptPage=ref(0),changePage=ref(0);
    const groups=computed<Section[]>(()=>[
      {kept:true,label:"保留文件",files:p.model.rows.filter(row=>row.reason!==undefined)},
      {kept:false,label:"撤销改动",files:p.model.rows.filter(row=>row.reason===undefined)},
    ]);
    watch(()=>p.model.rows,()=>{
      selected.value=null;
      keptPage.value=0;
      changePage.value=0;
    });
    function item(file:ReviewRow){
      const choice=selected.value;
      const expanded=choice?.file===file;
      const kept=file.reason!==undefined;
      function label(){
        return [
          glyph("",16,p.model.fileIcon),
          h("span",{class:"rb-file-main"},[
            h("span",{class:"rb-file-path"},[h("span",file.dir),file.name]),
            kept?h("span",{class:"rb-file-reason"},file.reason):null,
          ]),
          p.model.showAction?h("span",{class:["rb-file-state",{"is-kept":kept}]},
            kept?"保留":file.action==="delete"?"删除新增":"恢复"):null,
          file.read?h("span",{class:"rb-file-caret"},[glyph("",12,"M9 6l6 6-6 6")]):null,
        ];
      }
      function toggle(e:MouseEvent){
        if(!file.read)return;
        const opener=e.currentTarget;
        selected.value=expanded?null:{file,rows:file.read()};
        if(opener instanceof HTMLElement){
          void nextTick(()=>{
            if(opener.isConnected)opener.scrollIntoView({block:expanded?"nearest":"start",inline:"nearest"});
          });
        }
      }
      return h("div",{key:file.id,class:"rb-file-item"},[
        file.read?h(NButton,{
          quaternary:true,attrType:"button",class:"rb-file-row","aria-expanded":expanded,onClick:toggle,
        },{default:label}):h("div",{class:"rb-file-row"},label()),
        expanded?h(p.model.difference,{key:file.id,rows:choice.rows}):null,
      ]);
    }
    function section(g:Section){
      if(!g.files.length)return null;
      const page=g.kept?keptPage:changePage;
      return h("section",{key:g.label,class:"ui-dsec"},[
        h("div",{class:"ui-dsec-head"},[
          h("div",{class:"ui-dsec-title"},g.label),h("div",{class:"ui-dsec-aside"},g.files.length),
        ]),
        pageRail(page,g.files.length,FILES,g.label,()=>{if(!g.kept)selected.value=null;}),
        h("div",{class:"ui-inset"},g.files.slice(page.value*FILES,(page.value+1)*FILES).map(item)),
      ]);
    }
    return ()=>h("div",{class:"rb-file-groups","data-review-files":"vue"},groups.value.map(section));
  },
});
