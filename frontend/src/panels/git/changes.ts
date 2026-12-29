import { h } from "vue";
import { NCheckbox,NInput } from "naive-ui";
import { glyph } from "../../design/glyph";
import { act,diff,external,input,menu,note,plus,remove,tip,tool,windowed } from "./controls";
import type { Area,GitPort,Row } from "./contract";

const undo="M3 4v7h7M3 11c2-5 10-8 15-3a7 7 0 0 1-1 11H8";
const minus="M5 12h14";
function discard(p:GitPort,area:Area,paths:string[],label:string){
  const other=area==="untracked";
  p.pending({kind:"discard",paths:other?[]:paths,untracked:other?paths:[],label});
}
function file(p:GitPort,r:Row){
  const {name,dir}=p.path(r.path),staged=r.section==="staged",unknown=r.section==="untracked";
  const opened=p.select?.section===r.section&&p.select.path===r.path,exists=r.code!=="D";
  const label=p.label(r.code),path=r.oldPath?r.oldPath+" → "+r.path:r.path,busy=!!p.busy;
  const change=()=>staged?p.unstage([r.path]):p.stage([r.path]),open=()=>p.openFile(r.path);
  const button=staged?"取消暂存":"暂存";
  return h("div",{key:r.section+":"+r.path,class:"gp-row-wrap"},[
    h("div",{class:["gp-row",opened&&"is-active"]},[
      tip(path,()=>h("button",{type:"button",class:"gp-row-main","aria-expanded":opened,
        "aria-label":"查看差异 "+path+"，"+label,onClick:()=>p.openDiff(r.section,r.path)},[
        h("span",{class:"gp-file-ic"},[p.fileGlyph(name)]),
        h("span",{class:"gp-file-text"},[
          h("span",{class:"gp-name"},name),(dir||r.oldPath)&&h("span",{class:"gp-dir"},dir.slice(0,-1)+(r.oldPath?" ← "+r.oldPath:"")),
        ]),
        h("span",{class:"gp-state is-"+(unknown?"untracked":r.code.toLowerCase()),"aria-label":label},r.code==="?"?"U":r.code),
      ])),
      h("span",{class:"gp-row-ops"},[
        exists&&tool("在文件面板中打开 "+name,external,open),
        !staged&&tool((unknown?"删除 ":"放弃更改 ")+name,unknown?remove:undo,()=>discard(p,r.section,[r.path],r.path),busy),
        tool(button+" "+name,staged?minus:plus,change,busy),
      ]),
    ]),
    opened&&h("div",{class:"gp-diff-inline"},[
      h("div",{class:"gp-diff-actions"},[
        p.compare&&act("并排对比",()=>p.compare?.(r.path,staged)),exists&&act("打开文件",open),
        act(button,change,busy),act("自动换行",p.toggleWrap,false,false,false,p.wrap),
      ]),diff(p,r.section+":"+r.path),
    ]),
  ]);
}
function section(p:GitPort,key:Area,label:string){
  const rows=p.rows[key],expanded=!p.collapsed[key],busy=!!p.busy;
  if(!rows.length)return null;
  const staged=key==="staged",untracked=key==="untracked";
  const paths=()=>rows.map(r=>r.path);
  const all=()=>staged?p.unstage(paths()):p.stage(paths());
  const target=p.select?.section===key?rows.findIndex(row=>row.path===p.select?.path):-1;
  return h("section",{key,class:"gp-section"},[
    h("div",{class:"gp-section-head"},[
      h("button",{type:"button",class:"gp-section-title","aria-expanded":expanded,onClick:()=>p.toggle(key)},[
        glyph("",12,expanded?"m5 9 7 7 7-7":"m9 5 7 7-7 7"),
        h("span",{class:"gp-section-label"},label),h("span",{class:"gp-count"},rows.length),
      ]),
      h("div",{class:"gp-section-actions"},[
        tool(staged?"全部取消暂存":"全部暂存 "+label,staged?minus:plus,all,busy),
        !staged&&menu(label+"的更多操作",[
          {label:"全部暂存",use:all},
          {label:untracked?"贮藏当前改动（含未跟踪）…":"贮藏当前改动…",use:p.addStash},
          {danger:true,label:untracked?"删除全部未跟踪文件…":"放弃全部工作区更改…",
            use:()=>discard(p,key,paths(),label+"（"+rows.length+" 个文件）")},
        ],busy),
      ]),
    ]),
    expanded&&h("div",{class:"gp-section-body"},[
      windowed(key+":"+p.filter,rows,r=>file(p,r),target),
    ]),
  ]);
}
function merge(p:GitPort){
  const count=p.conflicts.length;
  return [
    p.merging&&h("div",{class:"gp-merge-banner"},[
      glyph("",14,"M12 3 2 21h20L12 3Zm0 6v5m0 3v.1"),
      h("span",{class:"gp-merge-text"},count?"合并进行中，"+count+" 个文件有冲突":"合并进行中，冲突已全部解决，可提交完成合并"),
      act("中止合并",p.abortMerge,!!p.busy),
    ]),
    !!count&&h("div",{class:"gp-conflict-box"},[
      h("div",{class:"gp-conflict-help"},"冲突文件需先选择保留哪一边，处理完再一起提交。"),
      h("div",{class:"gp-conflict-actions"},[windowed("conflicts",p.conflicts,({path})=>h("div",{key:path,class:"gp-conflict-row"},[
        tip(path,()=>h("span",{class:"gp-conflict-name"},[p.fileGlyph(p.path(path).name),h("span",{class:"gp-mono-ellipsis"},path)])),
        h("div",{class:"gp-conflict-ops"},[
          tool("在文件面板中打开 "+p.path(path).name,external,()=>p.openFile(path)),
          act("采用我方",()=>p.resolve(path,"ours"),!!p.busy),
          act("采用对方",()=>p.resolve(path,"theirs"),!!p.busy),
        ]),
      ]))]),
    ]),
  ];
}
function submit(p:GitPort){
  const count=p.message.split("\n",1)[0].length;
  return h("div",{class:"gp-commit"},[
    h(NInput,{value:p.message,rows:2,type:"textarea",inputProps:{"aria-label":"提交信息"},
      placeholder:p.staged>0||p.amend?"填写提交信息（Ctrl+Enter 提交）":"先暂存要提交的文件",
      onUpdateValue:p.setMessage,onKeydown:(e:KeyboardEvent)=>{
        if(!e.isComposing&&e.keyCode!==229&&e.key==="Enter"&&(e.ctrlKey||e.metaKey)&&p.allowed){
          e.preventDefault();p.submit(false);
        }
      }}),
    h("div",{class:"gp-commit-guidance"},[
      act("填入提交说明",()=>p.setMessage("更新 "+(p.single??p.staged+" 个文件")),!!p.busy||!!p.message.trim()||!p.staged),
      h("span",{class:count>72?"is-long":""},"首行 "+count+" / 72"),
    ]),
    h("div",{class:"gp-commit-foot"},[
      tip("把这次改动并入上一次提交，不新增提交记录",()=>h(NCheckbox,{
        size:"small",checked:p.amend,disabled:!!p.busy,onUpdateChecked:p.setAmend,label:"修改上次提交",
      })),
      h("div",{class:"gp-commit-actions"},[
        act("提交"+(p.staged?"（"+p.staged+"）":""),()=>p.submit(false),!p.allowed,false,p.busy==="commit"),
        act("提交并推送",()=>p.submit(true),!p.allowed,true,p.busy==="commit-push"),
        menu("更多提交操作",[
          {label:"撤销上次提交 (Soft Reset)…",use:()=>p.pending({kind:"reset-soft"})},
          {label:"贮藏当前改动…",use:p.addStash,disabled:p.state?.clean},
        ],!!p.busy),
      ]),
    ]),
  ]);
}
export function changes(p:GitPort){
  if(!p.state)return [note(p.error?"无法使用 Git":"正在读取仓库状态…")];
  const filtered=p.filter.trim()&&p.dirty>0&&!Object.values(p.rows).some(rows=>rows.length);
  return [
    p.showFilter&&h("div",{class:"gp-filter-bar"},[
      input("筛选变更文件","筛选变更文件（"+p.dirty+"）…",p.filter,p.setFilter),
    ]),
    h("div",{class:"gp-body"},[
      ...merge(p),section(p,"staged","已暂存的更改"),section(p,"unstaged","更改"),section(p,"untracked","未跟踪"),
      filtered&&h("div",{class:"gp-filter-empty"},["没有匹配「"+p.filter.trim()+"」的变更文件",act("清除筛选",()=>p.setFilter(""))]),
      p.state.clean&&!p.merging&&h("div",{class:"gp-clean"},[glyph("check",16),"工作区干净，没有未提交的改动"]),
    ]),
    submit(p),
  ];
}
