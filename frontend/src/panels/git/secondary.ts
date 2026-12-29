import { h } from "vue";
import { glyph } from "../../design/glyph";
import { act,count,diff,input,note,refresh,remove,stamp,tip,tool,windowed } from "./controls";
import type { GitPort,Branch,FileChange,Stash,Stats } from "./contract";

function file(p:GitPort,f:FileChange,selectable:boolean){
  const {dir,name}=p.path(f.path),active=p.file===f.path;
  return h("li",{key:f.path,class:selectable?"":"gp-stash-file"},[
    tip(f.path,()=>h(selectable?"button":"span",selectable?{
      type:"button",class:["gp-row-main gp-cv-file",active&&"is-active"],"aria-pressed":active,onClick:()=>p.openCommitFile(f.path),
    }:{class:"gp-stash-file-main"},[
      h("span",{class:"gp-file-ic"},[p.fileGlyph(name)]),h("span",{class:"gp-name"},name),
      dir&&h("span",{class:"gp-dir"},dir),
      h("span",{class:"gp-state is-"+f.code.toLowerCase(),"aria-label":p.label(f.code)},f.code==="?"?"U":f.code),
      h("span",{class:"gp-cv-count"},count(f)),
    ])),
  ]);
}
function stats(s:Stats){
  return [s.files.length+" 个文件 · ",count(s)];
}
function commit(p:GitPort){
  const c=p.detail;
  return h("div",{class:"gp-cv"},[
    h("div",{class:"gp-cv-nav"},[act("返回历史",p.closeCommit),h("span",{class:"gp-hist-sha"},p.openSha?.slice(0,8))]),
    p.commitBusy&&note("读取提交…"),
    c&&h("div",{class:"gp-cv-content"},[
      h("div",{class:"gp-cv-subject"},c.subject),
      h("div",{class:"gp-cv-meta"},[
        h("span",{class:"gp-hist-sha"},c.short),h("span",c.author),h("time",{datetime:c.date},p.date(c.date)),
        act("复制哈希",p.copySha),
      ]),
      p.body(c.message)&&h("pre",{class:"gp-cv-body"},p.body(c.message)),
      h("div",{class:"gp-cv-stat"},c.merge?"合并提交，不展开逐文件差异":stats(c)),
      c.files.length>0&&h("ul",{class:"gp-cv-files"},[
        windowed(c.sha,c.files,f=>file(p,f,true),p.file?c.files.findIndex(f=>f.path===p.file):-1),
      ]),
      p.file&&diff(p,"history:"+c.sha+":"+p.file),
    ]),
  ]);
}
export function history(p:GitPort){
  return h("div",{class:"gp-history"},p.openSha?[commit(p)]:[
    !p.history.length&&!p.historyBusy&&note("还没有提交记录"),
    h("ol",{class:"gp-hist-list"},[windowed("log",p.history,c=>
      h("li",{key:c.sha},[h("button",{class:"gp-hist-row",type:"button",onClick:()=>p.openCommit(c.sha)},[
        h("span",{class:["gp-hist-dot",c.refs.some(r=>r.kind==="head")&&"is-head"],"aria-hidden":true}),
        h("span",{class:"gp-hist-main"},[
          tip(c.subject,()=>h("span",{class:"gp-hist-subject"},c.subject)),
          h("span",{class:"gp-hist-meta"},[
            h("span",{class:"gp-hist-sha"},c.short),tip(c.author,()=>h("span",{class:"gp-hist-who"},c.author)),
            stamp(p,c.date),
          ]),
          c.refs.length>0&&h("span",{class:"wb-git-refs"},c.refs.map(r=>tip(r.name,()=>h("span",{class:"gp-ref is-"+r.kind},r.name)))),
        ]),
      ])]),
    )]),
    p.historyBusy&&note("读取历史…"),
    p.historyMore&&!p.historyBusy&&act("加载更多",p.loadMore),
  ]);
}
export function branch(p:GitPort,b:Branch,remote:boolean,close?:()=>void){
  function choose(){close?.();p.checkout(b.name);}
  function drop(){close?.();p.pending({kind:"delete-branch",name:b.name});}
  const name=tip(b.name,()=>h("span",{class:"gp-mono-ellipsis"},b.name));
  const erase=!remote&&!b.current&&tool("删除分支 "+b.name,remove,drop,!!p.busy);
  if(close)return h("div",{key:b.name,class:"wb-git-pick"},[
    h("button",{type:"button",disabled:b.current||!!p.busy,onClick:choose,"aria-current":b.current},[name,b.current&&glyph("check",14)]),erase,
  ]);
  return h("li",{key:b.name,class:["gp-list-row",b.current&&"is-current"]},[
    h("div",{class:"gp-list-main"},[
      h("span",{class:"gp-list-title"},[name,b.current&&h("span",{class:"gp-ref is-branch"},"当前")]),
      h("div",{class:"gp-list-meta"},[
        b.upstream&&tip(b.upstream,()=>h("span",{class:"gp-mono-ellipsis"},b.upstream??"")),b.date&&stamp(p,b.date),
      ]),
    ]),
    !b.current&&h("div",{class:"gp-list-ops"},[act("切换",choose,!!p.busy),erase]),
  ]);
}
export function branchList(p:GitPort,close?:()=>void){
  if(!p.branches)return note(p.branchBusy?"读取分支列表…":"无法读取分支列表");
  const query=close?"":p.branchQuery.trim().toLowerCase();
  return (["local","remote"] as const).map(key=>{
    const remote=key==="remote",rows:Branch[]=p.branches![key].filter(b=>!query||b.name.toLowerCase().includes(query));
    if(remote&&!rows.length)return null;
    return [
      h("div",{class:"gp-group-head"},[remote?"远程分支":"本地分支",h("span",{class:"gp-count"},rows.length)]),
      rows.length?h(close?"div":"ul",{class:"gp-list"},[
        windowed(key+":"+query,rows,b=>branch(p,b,remote,close)),
      ]):note("没有匹配的本地分支"),
    ];
  });
}
export function branches(p:GitPort){
  return h("div",{class:"gp-subview"},[
    h("div",{class:"gp-subview-bar"},[
      input("筛选分支","筛选分支…",p.branchQuery,p.setBranchQuery),act("新建分支",p.addBranch,!!p.busy),
    ]),
    h("div",{class:"gp-subview-scroll"},[branchList(p)]),
  ]);
}
function stash(p:GitPort,s:Stash){
  const open=p.expanded===s.index,d=p.stashDetail;
  return h("li",{key:s.sha,class:["gp-stash-item",open&&"is-open"]},[
    h("div",{class:"gp-stash-head"},[
      h("button",{class:"gp-stash-toggle",type:"button","aria-expanded":open,onClick:()=>p.toggleStash(s.index)},[
        glyph("",12,open?"m5 9 7 7 7-7":"m9 5 7 7-7 7"),
        h("span",{class:"gp-stash-info"},[
          h("span",{class:"gp-stash-top"},[
            h("span",{class:"gp-stash-ref"},s.ref),s.branch&&h("span",{class:"gp-ref is-branch"},s.branch),stamp(p,s.date),
          ]),
          tip(s.message,()=>h("span",{class:"gp-stash-msg"},s.message)),
        ]),
      ]),
      h("div",{class:"gp-stash-ops"},[
        tool("应用 "+s.ref,"M4 13v7h16v-7M12 3v12m-5-5 5 5 5-5",()=>p.restore("apply",s.index),!!p.busy,"应用并保留贮藏"),
        tool("弹出 "+s.ref,"M4 13v7h16v-7M12 15V3m-5 5 5-5 5 5",()=>p.restore("pop",s.index),!!p.busy,"应用成功后移除贮藏"),
        tool("删除 "+s.ref,remove,()=>p.pending({kind:"stash-drop",index:s.index,refName:s.ref,message:s.message}),!!p.busy),
      ]),
    ]),
    open&&h("div",{class:"gp-stash-detail"},p.loadingIndex===s.index?[note("读取文件变更…")]:d?[
      h("div",{class:"gp-stash-stat"},stats(d)),
      h("ul",{class:"gp-stash-files"},[windowed("stash:"+s.sha,d.files,f=>file(p,f,false))]),
      diff(p,"stash:"+s.sha),
    ]:[note("暂无变更详情")]),
  ]);
}
export function stashes(p:GitPort){
  const n=p.stashes.length;
  return h("div",{class:"gp-subview"},[
    h("div",{class:"gp-subview-bar"},[
      h("span",{class:"gp-subview-hint"},n?"共 "+n+" 条贮藏":"暂存工作区未提交的改动"),
      h("div",{class:"gp-subview-bar-ops"},[
        tool("刷新贮藏列表",refresh,p.refreshStash,p.stashBusy),act("新建贮藏",p.addStash,!!p.busy||!p.state||p.state.clean),
      ]),
    ]),
    n?h("div",{class:"gp-subview-scroll"},[h("ul",{class:"gp-stash-list"},[
      windowed("stashes",p.stashes,s=>stash(p,s),p.stashes.findIndex(s=>s.index===p.expanded)),
    ])]):note(p.stashBusy?"读取贮藏列表…":"还没有贮藏记录"),
  ]);
}
