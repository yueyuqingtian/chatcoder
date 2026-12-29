import {
  createTextVNode, defineComponent, h, onBeforeUnmount, onMounted, ref, type PropType,
} from "vue";
import { NButton } from "naive-ui";
import { glyph } from "../design/glyph";
import { useEnglish } from "../theme";
import { panelRows } from "./sessionPanelWindow";
import { fold, hint, icon, row, slotIcon, step, tip, type Icons, type Status } from "./sessionPanelRows";

/** 仅投影业务字段和操作，不读取 React store，也不会重新发出任何清单请求。 */
interface Panel { icons:Icons }
interface Step {
  key:string;
  title:string;
  status:Status;
  owner?:number | null;
  ownerKind?:"subagent" | "subsession" | null;
}
interface Agent { id:number; name:string }
interface Run { id:number; title:string; status:string; done:number; total:number }
interface Command {
  id:string;
  title:string;
  full:string;
  stopping:boolean;
  elapsed:(now:number,en:boolean)=>string;
}

export interface PlanState extends Panel { title:string; awaiting:boolean; open:()=>void }
export interface ProgressState extends Panel {
  entries:({kind:"row";row:Step} |
    {kind:"fold";fold:"done" | "todo";range:[number,number];rows:Step[]})[];
  resolve:(id:number,kind:Step["ownerKind"])=>{name:string;status:string;historical:boolean;open?:()=>void};
}
export interface AgentState {
  running:Agent[];
  pending:Agent[];
  finished:(Agent & { state:"done" | "failed" | "stopped" })[];
  show:(id:number,name:string)=>void;
}
export interface WorkflowState {
  open:Run[];
  finished:Run[];
  show:(id:number)=>void;
}
export interface BackgroundState extends Panel {
  tasks:Command[];
  tick:(fn:(now:number)=>void)=>()=>void;
  stop:(id:string)=>void;
}
export interface GitState extends Panel {
  files:number; additions:number; deletions:number; hasLineStats:boolean;
  repo:{ name:string; detached:boolean; oid?:string|null; branch?:string|null; ahead:number; behind:number };
  multiple:boolean;
  branchOpen:boolean;
  bind:(button:HTMLButtonElement|null)=>void;
  toggle:()=>void;
  open:()=>void;
}

const prop = <S>() => ({ state:{ type:Object as PropType<S>, required:true as const } });
export const PlanSection = defineComponent({
  name:"PlanPanel", props:prop<PlanState>(),
  setup(p) {
    const en=useEnglish();
    return () => {
      const s=p.state;
      return row({key:"plan",text:s.title,icon:icon(s.icons.listChecks),strong:true,
        tip:s.title+(en.value ? " · Open plan" : " · 点击查看计划文档"), action:s.open,
        statusLabel:s.awaiting ? (en.value ? "Review" : "待确认") : undefined});
    };
  },
});

const status = (kind:Status,en:boolean) => (en ? {
  running:"Running", done:"Completed", pending:"Pending", interrupted:"Stopped", failed:"Failed",
} : {
  running:"进行中", done:"已完成", pending:"待开始", interrupted:"已中断", failed:"失败",
})[kind];
const stateClass = (kind:Status) => "tcard-proc is-"+kind;
function owner(s:ProgressState,item:Step,en:boolean) {
  if (item.owner==null) return;
  const {name,status,historical,open}=s.resolve(item.owner,item.ownerKind);
  const fallback=(en ? "Subagent #" : "子代理 #")+item.owner;
  const label=historical ? (en ? "Switch to previous session: "+name : "切换到历史子会话「"+name+"」")
    : !open ? fallback : (en ? "Show subagent: "+name : "查看子代理「"+name+"」的执行过程");
  const tone=status==="running" || status==="in_progress" ? "run"
    : status==="failed" || status==="cancelled" ? "fail" : undefined;
  return tip(label,()=>h(open ? "button" : "span",{
    type:open ? "button" : undefined, class:"tcard-owner", "data-tone":tone, "aria-label":label,
    onClick:open,
  },icon(historical ? s.icons.deploymentUnit : s.icons.robot)));
}
export const ProcessSection = defineComponent({
  name:"ProgressPanel", props:prop<ProgressState>(),
  setup(p) {
    const en=useEnglish();
    return () => {
      const s=p.state;
      const line=(r:Step,index:number,folded=false) => row({
        key:r.key+":"+index, icon:step(r.status), text:r.title, cls:stateClass(r.status),
        statusLabel:status(r.status,en.value),trailing:owner(s,r,en.value),
      },folded);
      return h("div",{class:"tcard-proc-list"},panelRows("steps",s.entries,(entry,index) => {
        if (entry.kind==="row") return line(entry.row,index);
        const count=entry.rows.length;
        const done=entry.fold==="done";
        const span=(entry.range[0]+1)+"–"+(entry.range[1]+1);
        return fold("steps-"+entry.fold, {
          count,en:en.value,
          label:en.value ? count+(done ? " completed" : " remaining") : (done ? "已完成 " : "待处理 ")+count+" 项",
          hint:en.value ? "Steps "+span : "第 "+span+" 步",
          item:i=>line(entry.rows[i],i,true),
        });
      }));
    };
  },
});

function finishLabel(en:boolean, done:boolean, count:number) {
  return en ? count+(done ? " completed" : " ended") : (done ? "已完成 " : "已结束 ")+count+" 个";
}
export const SubagentSection = defineComponent({
  name:"SubagentPanel",props:prop<AgentState>(),
  setup(p) {
    const en=useEnglish();
    return () => {
      const s=p.state;
      const agent=(a:Agent,kind:Status,inPopup:boolean) => row({
        key:"agent-"+a.id, text:a.name, icon:step(kind), cls:stateClass(kind), action:()=>s.show(a.id,a.name),
        tip:a.name+(en.value ? " · Show progress" : " · 点击查看执行过程"),
        statusLabel:status(kind,en.value),
      },inPopup);
      // 工作中和排队中不是一类；失败、取消也不能算作完成。
      return [
        ...panelRows("agents",s.running,a=>agent(a,"running",false)),
        s.pending.length>0 && fold("waiting", {
          count:s.pending.length,en:en.value,
          label:en.value ? s.pending.length+" pending" : "待开始 "+s.pending.length+" 个",
          item:i=>agent(s.pending[i],"pending",true),
        }),
        s.finished.length>0 && fold("finished", {
          count:s.finished.length,en:en.value,
          label:finishLabel(en.value,s.finished.every(a=>a.state==="done"),s.finished.length),
          item:i=>{
            const a=s.finished[i];
            return agent(a,a.state==="stopped" ? "interrupted" : a.state,true);
          },
        }),
      ];
    };
  },
});

export const WorkflowSection = defineComponent({
  name:"WorkflowPanel", props:prop<WorkflowState>(),
  setup(p) {
    const en=useEnglish();
    return () => {
      const s=p.state;
      const run=(r:Run,finished:boolean) => {
        const kind = !finished ? (r.status==="running" ? "running" : "pending") : r.status==="succeeded" ? "done"
          : r.status==="failed" ? "failed" : "interrupted";
        return row({
          key:"run-"+r.id, text:r.title, icon:finished ? step(kind) : glyph("workflows",16),
          cls:stateClass(kind), tip:r.title+(en.value ? " · Show workflow" : " · 点击查看工作流详情"),
          statusLabel:status(kind,en.value),
          trailing:[
            r.status==="draft" && hint(en.value ? "Draft" : "草稿"),
            r.status==="waiting_human" && hint(en.value ? "Review" : "待确认"),
            r.status==="paused" && hint(en.value ? "Paused" : "已暂停"),
            r.total>0 && hint(r.done+"/"+r.total),
          ],
          action:()=>s.show(r.id),
        },finished);
      };
      return [
        ...panelRows("runs",s.open,r=>run(r,false)),
        s.finished.length>0 && fold("finished",{
          count:s.finished.length,en:en.value,
          label:finishLabel(en.value,s.finished.every(r=>r.status==="succeeded"),s.finished.length),
          item:i=>run(s.finished[i],true),
        }),
      ];
    };
  },
});

/** 共享会话节拍。只写变化的文本节点，不重新计算命令或按钮。 */
const Elapsed = defineComponent({
  name:"SessionElapsed", props:prop<{ task:Command; tick:BackgroundState["tick"] }>(),
  setup(p) {
    const en=useEnglish();
    const now=ref(Date.now());
    let unsub:(()=>void)|undefined;
    onMounted(()=>{unsub=p.state.tick(value=>{now.value=value;});});
    onBeforeUnmount(()=>unsub?.());
    return ()=>h("span", {class:"tcard-row-hint tcard-bg-elapsed"},[createTextVNode(p.state.task.elapsed(now.value,en.value))]);
  },
});

export const BgTaskSection = defineComponent({
  name:"BackgroundPanel", props:prop<BackgroundState>(),
  setup(p) {
    const en=useEnglish();
    return () => {
      const s=p.state;
      return panelRows("tasks",s.tasks,task => {
        const label = en.value ? "Stop this background command" : "停止这个后台命令";
        const title = task.stopping ? (en.value ? "Stopping…" : "正在停止…")
          : en.value ? "Stop and notify session" : "停止，并通知会话";
        return row({
          key:task.id,cls:"tcard-bg",icon:icon(s.icons.terminal),text:task.title,tip:task.full || task.title,
          trailing:[
            h(Elapsed,{state:{task,tick:s.tick}}),
            tip(title,()=>h(NButton,{
              class:"tcard-bg-stop",type:"error",size:"small",quaternary:true,circle:true,
              "aria-label":label,disabled:task.stopping,onClick:()=>s.stop(task.id),
            },{icon:()=>icon(s.icons.border)})),
          ],
        });
      });
    };
  },
});

/** Git 的三个可见操作由 Vue 绘制；现有分支选择、脏工作区确认和新建对话框仍由宿主管理。 */
export const GitRows = defineComponent({
  name:"GitPanel", props:prop<GitState>(),
  setup(p) {
    const en=useEnglish();
    const bind=(el:unknown) => p.state.bind(el instanceof HTMLButtonElement ? el : null);
    return () => {
      const s=p.state;
      const {repo,files,icons}=s;
      const label=repo.detached ? ((en.value ? "Detached " : "游离 ")+(repo.oid ?? "")).trim() : (repo.branch ?? "—");
      const count=en.value ? files+" files" : files+" 个文件";
      const clean=en.value ? "No changes" : "无更改";
      const changes=files===0 ? clean : count+(en.value ? " · Show changes" : "有未提交的改动 · 点击在 Git 面板查看");
      const detail=en.value ? s.additions+" added, "+s.deletions+" removed"
        : "新增 "+s.additions+" 行，删除 "+s.deletions+" 行";
      const diff=files && s.hasLineStats ? h("span",{class:"tcard-diffstat","aria-label":detail},[
        h("span",{class:"is-add"},"+"+s.additions),h("span",{class:"is-del"},"-"+s.deletions),
      ]) : hint(files ? count : clean);
      const push=en.value ? "Commit or push" : "提交或推送";
      const ahead=[repo.ahead>0 ? "↑"+repo.ahead : "",repo.behind>0 ? "↓"+repo.behind : ""].filter(Boolean).join(" ");
      return [
        row({key:"changes",text:en.value ? "Changes" : "更改",
          icon:icon(icons.diff),tip:changes,trailing:diff,action:s.open}),
        tip(label,()=>h("button",{
          ref:bind,type:"button",class:["tcard-row","tcard-row-btn","tcard-branch-row",s.branchOpen && "is-open"],
          "aria-haspopup":"listbox","aria-expanded":s.branchOpen,
          "aria-label":en.value ? "Switch branch: "+label : "分支 "+label+"，点击切换",
          onClick:s.toggle,
        },[
          slotIcon(icon(icons.branches)),
          h("span",{class:"tcard-row-text tcard-row-fit tcard-row-strong"},label),
          icon("M6 9 12 15 18 9",13,"tcard-branch-caret"+(s.branchOpen?" is-open":"")),
          h("span",{class:"tcard-row-fill"}),
          s.multiple && hint(repo.name),
        ]),"branch"),
        row({key:"push",icon:icon(icons.nodeIndex),text:push,tip:push+(ahead ? " · "+ahead : ""),
          trailing:ahead && hint(ahead),action:s.open}),
      ];
    };
  },
});
