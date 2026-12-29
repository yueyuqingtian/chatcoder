import { h } from "vue";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { useChatStore } from "../../store/chat";
import { api } from "../../api/client";
import { post } from "../../api/client.transport";
import { formatRelativeTime } from "../../utils/time";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { ArchiveView } from "../../../../frontend/src/plugins/archive";
import { canOpenRestoredSession,type ArchiveHost } from "../../../../frontend/src/core/archive";
import { archiveRestoreTransport } from "../../../../frontend/src/core/archiveRestoreTransport";

const host: ArchiveHost = {
  async read() {
    const [projects,sessions] = await Promise.all([
      api.listProjects({ include_archived:true }), api.listSessions(undefined,true),
    ]);
    return {
      projects: projects.map(({id,name,path,archived,parent_project_id,updated_at,created_at})=>
        ({id,name,path,archived,parent_project_id,updated_at,created_at})),
      sessions: sessions.map(({id,title,project_id,status,last_activity_at,has_running,workflow_running,created_at,side_parent_id})=>
        ({id,title,project_id,status,last_activity_at,has_running,workflow_running,created_at,side_parent_id})),
    };
  },
  refresh: () => useChatStore.getState().loadBootstrap(),
  ...archiveRestoreTransport,
  // 对齐 S20 双步事务契约：预览与携带 expected_scope 的确认分离，不在旧后端混用旧删除接口。
  preview: ids => post("/archive/purge", {
    archive_action: "preview",
    scope_project_ids: ids.project_ids,
    scope_session_ids: ids.session_ids,
  }),
  purge: (ids, scope) => post("/archive/purge", {
    archive_action: "confirm",
    expected_scope: scope,
    scope_project_ids: ids.project_ids,
    scope_session_ids: ids.session_ids,
  }),
  relative: formatRelativeTime,
  watchRestoreScope: invalidate => {
    const off=useChatStore.subscribe((state,prior)=>{
      if (state.currentSessionId!==prior.currentSessionId || state.currentProjectId!==prior.currentProjectId) {
        invalidate();
        return;
      }
      const from=prior.projects.find(p=>p.id===prior.currentProjectId);
      const to=state.projects.find(p=>p.id===state.currentProjectId);
      const oldSession=prior.sessions.find(s=>s.id===prior.currentSessionId);
      const newSession=state.sessions.find(s=>s.id===state.currentSessionId);
      if (from?.path!==to?.path || from?.created_at!==to?.created_at ||
          oldSession?.created_at!==newSession?.created_at || oldSession?.project_id!==newSession?.project_id) invalidate();
    });
    window.addEventListener("chatcoder:leave-settings",invalidate);
    return ()=>{off();window.removeEventListener("chatcoder:leave-settings",invalidate);};
  },
  open(item,current) {
    if(!current())return;
    const state=useChatStore.getState();
    if(!canOpenRestoredSession(item,state.projects,state.sessions))throw Error("请从侧栏重新打开会话。");
    // switchSession publishes selection before its first await. Do not
    // schedule leave-settings after the new session's network work.
    void state.switchSession(item.id).catch(()=>{ /* The conversation owns its load/error state. */ });
    const chosen=useChatStore.getState();
    if (chosen.currentSessionId!==item.id || (item.projectId!==null&&chosen.currentProjectId!==item.projectId)) {
      throw Error("请从侧栏重新打开会话。");
    }
    window.dispatchEvent(new CustomEvent("chatcoder:leave-settings"));
  },
};

export default function Archive() {
  return <NaiveHost node={h(WorkbenchTheme,null,{default:()=>h(ArchiveView,{host})})}/>;
}
