/** 首页只订阅当前项目的会话元数据。无新 API，不复制消息、路径或会话原记录。 */
import type { Bridge } from "../../../frontend/src/core/host";
import { offerHistory,type TaskLink } from "../../../frontend/src/core/homeHistory";
import { useChatStore } from "../store/chat";
import { parseServerTime } from "../utils/time";

type State=ReturnType<typeof useChatStore.getState>;
type Task=State["sessions"][number];
function here(task:Task,project:number){
  return task.project_id===project && task.status!=="archived" && task.side_parent_id==null;
}

function recent(state:State):TaskLink[]{
  const project=state.currentProjectId;
  if(project==null||!state.projects.some(p=>p.id===project&&!p.archived))return [];
  // 找到最近两个。只在进入前两名时建立候选，不对整份大目录做二次排序。
  const out:TaskLink[]=[];
  for(const task of state.sessions){
    if(!here(task,project))continue;
    const stamp=parseServerTime(task.last_activity_at)||parseServerTime(task.created_at)||0;
    const pos=out.findIndex(r=>stamp>r.stamp||stamp===r.stamp&&task.id>r.id);
    if(pos<0&&out.length===2)continue;
    const id=task.id;
    const link={id,title:task.title?.trim()||"",stamp,open:()=>{
      const now=useChatStore.getState();
      // 在数据通知到画面刷新的间隙，不允许跳去另一个项目或已归档的任务。
      if(now.currentProjectId!==project||!now.projects.some(p=>p.id===project&&!p.archived)
          ||!now.sessions.some(r=>r.id===id&&here(r,project)))return;
      void now.switchSession(id);
    }};
    if(pos<0)out.push(link);
    else out.splice(pos,0,link);
    if(out.length>2)out.length=2;
  }
  return out;
}

export function attachHomeHistory(bridge:Bridge){
  return offerHistory(bridge,show=>{
    let frame=0,last:TaskLink[]=[];
    function read(){
      frame=0;
      const rows=recent(useChatStore.getState());
      if(last.length===rows.length&&rows.every((r,i)=>r.id===last[i].id&&r.title===last[i].title&&r.stamp===last[i].stamp))return;
      show(last=rows);
    }
    read();
    const stop=useChatStore.subscribe((now,before)=>{
      if(now.currentProjectId!==before.currentProjectId){if(frame)cancelAnimationFrame(frame);read();return;}
      if(frame||now.sessions===before.sessions&&now.projects===before.projects)return;
      frame=requestAnimationFrame(read);
    });
    return ()=>{stop();if(frame)cancelAnimationFrame(frame);};
  });
}
