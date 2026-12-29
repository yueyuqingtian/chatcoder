import {computed,defineComponent,h,nextTick,onBeforeUnmount,onMounted,ref,shallowRef,type PropType} from "vue";
import {NButton,NModal,NPagination,NSpin} from "naive-ui";
import {get} from "../../../client/src/api/client.transport";
import {projectForkHistory,type ForkCatalog,type ForkKind,type ForkOwner} from "../native-stream/forkHistory";

const kinds:ForkKind[]=["tasks","workflows","nodes"];
const group:Record<ForkKind,[string,string]>={tasks:["任务","Tasks"],workflows:["工作流","Workflows"],nodes:["步骤","Steps"]};
const names:Record<string,[string,string]>={
  pending:["待处理","Pending"],queued:["排队中","Queued"],ready:["就绪","Ready"],running:["进行中","Running"],
  in_progress:["进行中","In progress"],awaiting_confirmation:["待确认","Awaiting confirmation"],needs_review:["待审核","Needs review"],
  waiting:["等待中","Waiting"],waiting_approval:["待审批","Awaiting approval"],paused:["已暂停","Paused"],
  blocked:["受阻","Blocked"],skipped:["已跳过","Skipped"],completed:["已完成","Completed"],done:["已完成","Done"],
  failed:["失败","Failed"],cancelled:["已取消","Cancelled"],interrupted:["已中断","Interrupted"],
  terminated:["已结束","Terminated"],draft:["草稿","Draft"],archived:["已归档","Archived"],
  superseded:["已替代","Superseded"],succeeded:["成功","Succeeded"],
};
const pageSize=24;
export const ForkHistoryDialog=defineComponent({
  name:"NativeForkHistory",
  props:{scope:{type:Object as PropType<ForkOwner>,required:true},en:Boolean,
    owns:{type:Function as PropType<()=>boolean>,required:true}},
  emits:["close"],
  setup(p,{emit}){
    const catalog=shallowRef<ForkCatalog>(),tab=ref<ForkKind>("tasks"),page=ref(1);
    const state=ref<"loading"|"ready"|"failed"|"large">("loading");
    const start=ref<HTMLElement>();
    let read:AbortController|undefined,alive=true;
    const tr=(zh:string,en:string)=>p.en?en:zh;
    const activeRows=computed(()=>catalog.value?.[tab.value]??[]);
    const paged=computed(()=>activeRows.value.slice((page.value-1)*pageSize,page.value*pageSize));
    function stop(){read?.abort();read=undefined;}
    function close(){stop();emit("close");}
    async function load(){
      if(!alive||!p.owns()||read)return;
      const id=p.scope.id,controller=read=new AbortController();
      const same=()=>alive&&read===controller&&!controller.signal.aborted&&p.owns()&&id===p.scope.id;
      state.value="loading";catalog.value=undefined;page.value=1;
      try{
        const result=await get<unknown>("/sessions/"+id+"/fork-history",controller.signal);
        if(!same())return;
        catalog.value=projectForkHistory(result,id);
        state.value="ready";
      }catch(e){
        if(same())state.value=e instanceof Error&&e.message==="oversize-snapshot"?"large":"failed";
      }finally{if(read===controller)read=undefined;}
    }
    onMounted(()=>void load());
    onBeforeUnmount(()=>{alive=false;stop();});
    function stepPage(n:number){
      page.value=n;
      void nextTick(()=>start.value?.focus({preventScroll:true}));
    }
    return ()=>h(NModal,{show:true,preset:"card",title:tr("分支历史","Branch history"),
      style:{width:"min(640px, calc(100vw - 24px))"},"data-fork-history":true,
      "aria-label":tr("分支历史 · 只读","Branch history · read-only"),
      "onUpdate:show":(shown:boolean)=>{if(!shown)close();}},{
      default:()=>[
        h("p",tr("这是创建分支时保存的只读记录。这里的状态不是当前进度，不会运行任务或发送消息。",
          "This read-only snapshot shows the status when the branch was made. Nothing here runs a task or sends a message.")),
        state.value==="loading"&&h("div",{role:"status"},[h(NSpin,{size:"small"}),tr(" 正在读取分支历史…"," Reading branch history…")]),
        state.value==="failed"&&h("div",{role:"alert"},[
          h("p",tr("无法核实分支历史，未显示记录。","Could not verify the branch history. No records are shown.")),
          h(NButton,{size:"small",onClick:()=>void load()},{default:()=>tr("重新读取","Try reading again")}),
        ]),
        state.value==="large"&&h("p",{role:"alert"},tr("该快照超过可安全预览的大小，未显示记录。","This snapshot is too large to preview safely.")),
        catalog.value&&state.value==="ready"&&h("div",[
          h("div",{role:"group","aria-label":tr("历史记录类型","Historical record type")},kinds.map(key=>
            h(NButton,{key,size:"small",quaternary:key!==tab.value,"aria-pressed":key===tab.value,
              onClick:()=>{tab.value=key;page.value=1;}},{default:()=>group[key][p.en?1:0]+" · "+catalog.value![key].length}))),
          h("h4",{ref:start,tabindex:-1},group[tab.value][p.en?1:0]),
          paged.value.length?h("ul",{style:{maxHeight:"48vh",overflowY:"auto"}},paged.value.map(row=>
            h("li",{key:row.id},[h("b",{dir:"auto"},row.title||tr("未命名记录","Untitled record")),
              row.workflowTitle?h("small",{dir:"auto"}," · "+row.workflowTitle):null,
              h("span"," · "+(row.status&&names[row.status]?names[row.status][p.en?1:0]:tr("状态未知","Status unknown")))]))):
            h("p",{role:"status"},tr("这类历史记录为空。","There are no historical records of this type.")),
          activeRows.value.length>pageSize&&h(NPagination,{size:"small",simple:true,page:page.value,itemCount:activeRows.value.length,
            pageSize,"onUpdate:page":stepPage}),
        ]),
      ],
      footer:()=>h(NButton,{onClick:close},{default:()=>tr("关闭","Close")}),
    });
  }
});

