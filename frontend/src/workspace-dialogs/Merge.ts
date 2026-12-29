import { computed, defineComponent, h, ref, watch, type PropType } from "vue";
import { NButton, NInput, NSwitch } from "naive-ui";
import { glyph } from "../design/glyph";
import { pager, tip } from "./Folders";
import "./merge.css";

type Badge={path:string;status:string;label:string;kind:string;note:string;resolved:boolean;
  blocked:boolean;editable:boolean;manual:boolean};
export type Changes={
  files:Badge[]; src:string;dst:string;busy:boolean;loading:boolean;ready:boolean;
  fallback:boolean;allResolved:boolean;failure:string;open(path:string):void;
};

export const ChangesList=defineComponent({
  props:{view:{type:Object as PropType<Changes>,required:true}},
  setup(p){
    const index=ref(1),query=ref(""),attention=ref(false),root=ref<HTMLElement>(),size=32;
    const matches=computed(()=>{
      const filter=query.value.trim().toLowerCase();
      return p.view.files.filter(f=>(!attention.value||f.blocked)&&(!filter||f.path.toLowerCase().includes(filter)));
    });
    watch(()=>matches.value.length,n=>{index.value=Math.min(index.value,Math.max(1,Math.ceil(n/size)));});
    function change(n:number){index.value=n;if(root.value)root.value.scrollTop=0;}
    return ()=>{
      const v=p.view,rows=matches.value,first=(index.value-1)*size;
      if(v.loading)return h("div",{class:"navpage-empty",role:"status"},"正在检测差异…");
      if(!v.ready)return null;
      if(!v.files.length)return h("div",{class:"navpage-empty"},v.src+"与"+v.dst+"没有差异，无需合并。");
      const outstanding=v.files.filter(f=>f.blocked).length;
      const deletions=v.files.filter(f=>f.status==="deleted").length;
      return [
        h("div",{class:"merge-filelist-hint"},[
          v.fallback&&h("span",{class:"merge-engine-warn"},"当前 Git 不支持内存合并，正在使用兼容模式。"),
          "共 "+v.files.length+" 个文件，"+outstanding+" 个待处理"+(deletions?"，包含 "+deletions+" 个删除项":"")+"。",
          v.allResolved&&h("span",{class:"merge-all-resolved"},[glyph("check",13),"全部冲突已解决，可提交合并"]),
        ]),
        v.failure&&h("div",{class:"merge-error merge-error-block",role:"status"},v.failure),
        h("div",{class:"wb-source-search"},[
          h(NInput,{size:"small",clearable:true,placeholder:"按路径查找",
            inputProps:{"aria-label":"筛选差异文件"},value:query.value,
            onUpdateValue:(text:string)=>{query.value=text;change(1);}}),
          h("span",rows.length+" 项"),
          h("span","仅待处理"),h(NSwitch,{size:"small","aria-label":"仅待处理",
            value:attention.value,onUpdateValue:(on:boolean)=>{attention.value=on;change(1);}}),
        ]),
        h("div",{class:"merge-filelist",ref:root},[
          ...rows.slice(first,first+size).map(file=>h("div",{class:"merge-file-row",key:file.path},[
            h("span",{class:["merge-file-status",file.status]},file.label),glyph("rules",13),
            tip(file.path,()=>h("span",{class:"merge-file-path",tabindex:0},file.path)),
            file.note?tip(file.note,()=>h("span",{class:"merge-file-binary",tabindex:0},file.kind)):
              h("span",{class:file.blocked?"merge-file-conflict":"merge-file-auto"},file.kind),
            file.resolved&&h("span",{class:"merge-file-done"},"已解决"),
            file.manual&&h("span",{class:"merge-file-manual"},"需人工选侧"),
            file.editable&&h(NButton,{size:"tiny",quaternary:true,disabled:v.busy,
              onClick:()=>v.open(file.path)},{default:()=>"合并"}),
          ])),
          !rows.length&&h("div",{class:"navpage-empty",role:"status"},"没有匹配的文件"),
        ]),
        pager(rows.length,size,index.value,change),
      ];
    };
  },
});

export type MergeCommands={
  busy:boolean;loading:boolean;ai:boolean;hasPreview:boolean;blocked:boolean;active:boolean;
  done:number;count:number;close():void;repeat():void;suggest():void;review():void;
};
export function commands(p:MergeCommands){
  return [
    h(NButton,{size:"small",quaternary:true,onClick:p.close},{default:()=>"取消"}),
    h(NButton,{size:"small",quaternary:true,disabled:p.busy||p.loading||p.active,onClick:p.repeat},
      {default:()=>[glyph("",14,"M4 10a8 8 0 1 1 1 7M4 4v6h6"),"重新检测"]}),
    h(NButton,{size:"small",quaternary:true,disabled:p.busy||!p.hasPreview||p.loading||p.active,onClick:p.suggest},
      {default:()=>p.ai?"AI 合并中…":"一键 AI 智能合并"}),
    h(NButton,{size:"small",type:"primary",disabled:p.busy||p.blocked||p.loading||p.active,onClick:p.review},
      {default:()=>"提交合并"+(p.count?"（已解决 "+p.done+"/"+p.count+"）":"")}),
  ];
}

export type EditorControls={
  path:string;busy:boolean;index:number;count:number;markers:boolean;toMain:boolean;
  back():void;step(n:number):void;ask():void;
  resolve(side:"ours"|"theirs"|"both"):void;every(side:"ours"|"theirs"):void;
};
export function controls(v:EditorControls){
  const button=(label:string,action:()=>void,disabled=false)=>h(NButton,
    {quaternary:true,size:"tiny",disabled:v.busy||disabled,onClick:action},{default:()=>label});
  return [
    h("div",{class:"merge-workbench-head"},[
      button("返回文件列表",v.back),
      h("span",{class:"merge-workbench-path",tabindex:0},v.path),
      v.count>0&&h("span",{class:"merge-hunk-nav"},[
        "冲突 "+(v.index+1)+"/"+v.count,
        button("上一处冲突",()=>v.step(-1),v.index<=0),
        button("下一处冲突",()=>v.step(1),v.index>=v.count-1),
      ]),
      button(v.busy?"生成中…":"AI 建议",v.ask),
    ]),
    v.count>0&&h("div",{class:"merge-hunk-actions"},[
      h("span","当前冲突块："),
      button("接受左侧（"+(v.toMain?"工作树":"主工作区")+"）",()=>v.resolve("theirs")),
      button("接受右侧（"+(v.toMain?"主工作区":"工作树")+"）",()=>v.resolve("ours")),
      button("两者都保留",()=>v.resolve("both")),h("span",{class:"merge-hunk-sep"}),
      button("全部采用左侧",()=>v.every("theirs")),button("全部采用右侧",()=>v.every("ours")),
    ]),
    h("div",{role:"status",class:"wb-edit-hint"},v.markers?"请先清除合并结果中的冲突标记，再保存。":"请核对合并结果，保存后回到文件列表。"),
  ];
}
