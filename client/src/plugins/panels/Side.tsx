import { h, type VNode } from "vue";
import { useChatStore } from "../../store/chat";
import { useSideChatStore } from "../../store/sideChat";
import { useSidePanelState, oneLine } from "../../components/panel/SidePanel";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { ComposerCore } from "../../components/chat/ComposerCore";
import { MessageFlow } from "../../components/chat/MessageFlow";
import { ConvoScopeProvider } from "../../components/chat/convoScope";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { SideHeader, SidePicker, contextLine, sideEmpty, type SideData, type SideOps } from "../../../../frontend/src/panels/Side";

function themed(render:()=>VNode){return h(WorkbenchTheme,null,{default:render});}
const features={jumpDots:false,search:false,planCard:false,suggestionCard:false};
function Current({visible}:{visible:boolean}){
  const s=useSidePanelState(visible);
  const {activeId,parentId,refPicking,mainTurns}=s;
  // 不复制原始会话记录。仅在展开引用层时提取短预览，注入与回填沿用现有宿主实现。
  const choices=(start:number,limit:number)=>mainTurns.slice(start,start+limit).map(t=>({
    key:t.key,question:oneLine(t.user,60),answer:oneLine(t.agent,80),
  }));
  const data:SideData={
    active:activeId,children:s.children.map((c,i)=>({id:c.id,running:s.running[i]==="1"})),
    loading:s.loading,creating:s.creating,removing:s.removing,error:!!s.error,hasReply:!!s.replyText,
    references:s.refCount,open:s.refPicking,total:mainTurns.length,choices,picked:s.picked,all:s.allPicked,
  };
  const ops:SideOps={
    picker:el=>{s.pickerRef.current=el;},trigger:el=>{s.quoteBtnRef.current=el;},
    select:s.setActiveId,toggle:()=>s.setRefPicking(v=>!v),close:()=>s.setRefPicking(false),
    reload:s.reload,create:()=>void s.createSide(),remove:()=>s.setRemoveTarget(s.children.find(c=>c.id===activeId)??null),
    back:s.sendBack,pick:s.togglePick,selectAll:s.toggleAll,cancel:()=>{s.setRefPicking(false);s.setPicked(new Set());},
    apply:s.applyContext,
  };
  return <div className="sd-panel wb-side">
    {parentId!=null&&<NaiveHost node={themed(()=>h(SideHeader,{data,ops}))}/>}
    {activeId==null?<NaiveHost className="wb-side-blank" node={themed(()=>sideEmpty(parentId==null,s.loading,s.creating,ops.create,!!s.error))}/>:
      <ConvoScopeProvider sessionId={activeId}>
        <div className="sd-convo">
          {refPicking&&<NaiveHost className="wb-side-overlay" node={themed(()=>h(SidePicker,{data,ops}))}/>}
          <div className="sd-body">
            <MessageFlow key={activeId} visible={visible} features={features} emptyText="这是新的侧边会话，直接在下方提问"/>
          </div>
          {s.contextDraft&&<NaiveHost node={themed(()=>contextLine(s.refCount,s.draftSize,
            ()=>useSideChatStore.getState().setSideContext(activeId,"")))}/>}
          <div className="sd-composer"><ComposerCore variant="chat" followFocusRequest={false}/></div>
        </div>
      </ConvoScopeProvider>}
    <ConfirmDialog open={s.removeTarget!=null} title="删除侧边会话"
      message="将永久删除这个侧边会话及其全部消息与运行记录，无法恢复。若它正在运行，会先停止当前回复。"
      confirmLabel="删除" danger busy={s.removing} busyLabel="正在删除…"
      onCancel={()=>s.setRemoveTarget(null)} onConfirm={()=>{if(s.removeTarget)void s.removeSide(s.removeTarget);}}/>
  </div>;
}
export function SidePanel({visible=true}:{visible?:boolean}){
  const parentId=useChatStore(s=>s.currentSessionId);
  return <Current key={parentId??"new"} visible={visible}/>;
}
