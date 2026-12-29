import { defineComponent, h, ref, watch, type PropType } from "vue";
import { NButton, NInput } from "naive-ui";
import { glyph } from "../design/glyph";
import { pager } from "./Folders";
import { section } from "./Project";
import "./tree.css";

type Repo={name:string;path:string;is_root:boolean;has_commits:boolean;dirty?:boolean;branch?:string|null};
export type CreateView={
  explain:string; withName:boolean; showRepos:boolean; loading:boolean; multi:boolean;
  noRepo:boolean; nothingPicked:boolean; single:Repo|null;
  rows:Repo[]|null; picked:Set<string>; toggle(path:string):void;
  name:string; branch:string; invalid:boolean; busy:boolean;
  edit(value:string):void; changeBranch(value:string):void;
  base:string; error:string|null; readFailed:boolean; retry():void;
};
const branchMark=()=>glyph("worktrees",15);

const Repositories=defineComponent({
  props:{view:{type:Object as PropType<CreateView>,required:true}},
  setup(p){
    const page=ref(1),query=ref(""),size=12;
    watch(()=>p.view.rows,()=>{page.value=1;query.value="";});
    function body(v:CreateView){
      if(v.loading)return [h("div",{class:"wtc-hint",role:"status"},"正在读取仓库…")];
      if(v.readFailed)return [h("div",{class:"wtc-base is-warn",role:"alert"},[
        h("span","未能读取可用仓库。"),h(NButton,{size:"small",onClick:v.retry},{default:()=>"重试"}),
      ])];
      if(v.noRepo)return [h("div",{class:"wtc-base is-warn",role:"status"},"这个项目还没有任何提交，先在仓库中提交一次，再创建工作树。")];
      if(!v.multi)return [];
      const first=(page.value-1)*size;
      const rows=v.rows??[],filter=query.value.trim().toLowerCase();
      const matches=filter?rows.filter(r=>(r.name+" "+r.path+" "+(r.branch??"")).toLowerCase().includes(filter)):rows;
      return [
        rows.length>size&&h("div",{class:"wb-source-search"},[
          h(NInput,{size:"small",value:query.value,clearable:true,placeholder:"按名称、路径或分支筛选",
            inputProps:{"aria-label":"筛选仓库"},onUpdateValue:(text:string)=>{page.value=1;query.value=text;}}),
          h("span",{role:"status"},matches.length+" 个匹配 · 已选 "+v.picked.size),
        ]),
        ...matches.slice(first,first+size).map(r=>{
          const selected=v.picked.has(r.path),disabled=!r.has_commits;
          return h("label",{key:r.path,class:["wtc-repo",selected&&"is-picked",disabled&&"is-disabled"]},[
            h("input",{type:"checkbox",checked:selected,disabled:disabled||v.busy,
              onChange:()=>{if(!disabled&&!v.busy)v.toggle(r.path);}}),
            h("span",{class:"wtc-repo-main"},[
              h("span",{class:"wtc-repo-name"},[
                r.name,r.is_root&&h("span",{class:"wtc-repo-tag"},"项目根"),
                disabled&&h("span",{class:"wtc-repo-tag is-warn"},"无提交"),
              ]),
              h("span",{class:"wtc-repo-path"},r.path),
            ]),
            h("span",{class:"wtc-repo-side"},[
              h("span",{class:"wtc-repo-branch"},r.branch||"—"),
              r.dirty&&h("span",{class:"wtc-repo-dirty"},"有未提交改动"),
            ]),
          ]);
        }),
        !matches.length&&h("div",{class:"wtc-hint",role:"status"},"没有匹配的仓库，已选范围未变。"),
        pager(matches.length,size,page.value,n=>{page.value=n;}),
        h("div",{class:"wtc-hint"},"默认选中所有有提交的仓库。筛选只改变显示范围，其他页已勾选的仓库会一同创建。"),
      ];
    }
    return ()=>section("仓库",h("div",{class:"wtc-repos"},body(p.view)));
  },
});

export function createFields(v:CreateView){
  function field(caption:string,label:string,value:string,placeholder:string,change:(v:string)=>void,hint:string,error=false){
    return h("div",{class:"wb-tree-field"},[
      h("span",{class:"ui-dsec-title"},caption),
      h(NInput,{value,placeholder,disabled:v.busy,inputProps:{"aria-label":label,"aria-invalid":error},
        status:error?"error":undefined,onUpdateValue:change}),
      h("span",{class:error?"wtc-error":"wtc-hint",role:error?"alert":undefined},hint),
    ]);
  }
  const single=v.single;
  return [
    h("div",{class:"ui-inset wb-tree-caption"},[
      branchMark(),h("div",[h("strong","独立的工作目录与分支"),h("p",v.explain)]),
    ]),
    v.showRepos&&(v.loading||v.multi||v.noRepo||v.readFailed)&&h(Repositories,{view:v}),
    section(v.withName?"名称与分支":"分支",h("div",{class:"wtc-form"},[
      v.withName&&field("名称","工作树名称",v.name,"如：登录页改版",v.edit,"留空则自动生成，用于侧栏显示"),
      field("分支","分支名",v.branch,"如：feat/login-redesign",v.changeBranch,
        v.invalid?"只能包含字母、数字与 . _ - /":"留空则以名称自动生成新分支",v.invalid),
      (v.base||single)&&h("div",{class:"wtc-base"},[
        branchMark(),h("span",[
          ...(single?["仓库 ",h("b",single.name)," · 当前分支 ",h("b",single.branch||"—"),single.dirty?" · 有未提交改动":""]
            :["从 ",h("b",v.base)," 创建新分支"]),
          "；工作树目录位于仓库的 ",h("code",".chatcoder/worktrees")," 下。",
        ]),
      ]),
      v.nothingPicked&&h("div",{class:"wtc-base is-warn",role:"status"},"至少选择一个仓库才能创建工作树。"),
    ])),
    v.error&&h("div",{class:"wtc-error",role:"alert"},v.error),
  ];
}
