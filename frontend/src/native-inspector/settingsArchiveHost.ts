// 此设置插件独立按需加载；宿主适配器只转接能力，界面由对应的 Vue 单文件组件负责。
import { defineComponent, h, watch } from "vue";
import { api } from "../../../client/src/api/client";
import { post } from "../../../client/src/api/client.transport";
import { formatRelativeTime } from "../../../client/src/utils/time";
import { canOpenRestoredSession, type ArchiveHost } from "../core/archive";
import { archiveRestoreTransport } from "../core/archiveRestoreTransport";
import { ArchiveView } from "../plugins/archive";
import { scopeProp as props } from "../native-desk/contract";

export const archive=defineComponent({
  name:"NativeArchive",props,
  setup({scope}){
    const host:ArchiveHost={
      async read(){
        const [projects,sessions]=await Promise.all([api.listProjects({include_archived:true}),api.listSessions(undefined,true)]);
        return {projects,sessions};
      },
      refresh:()=>scope.reload(),
      ...archiveRestoreTransport,
      // 旧服务忽略新增字段，但识别不到旧 ID 字段，只会拒绝请求、不会删除。
      preview:ids=>post("/archive/purge",{archive_action:"preview",
        scope_project_ids:ids.project_ids,scope_session_ids:ids.session_ids}),
      purge:(ids,scope)=>post("/archive/purge",{archive_action:"confirm",expected_scope:scope,
        scope_project_ids:ids.project_ids,scope_session_ids:ids.session_ids}),
      relative:formatRelativeTime,
      watchRestoreScope:invalidate=>watch([
        ()=>scope.route,()=>scope.settingsTab,()=>scope.projectId,()=>scope.sessionId,()=>scope.profile,
        ()=>scope.projects.find(p=>p.id===scope.projectId)?.path,
        ()=>scope.projects.find(p=>p.id===scope.projectId)?.created_at,
        ()=>scope.sessions.find(s=>s.id===scope.sessionId)?.created_at,
        ()=>scope.sessions.find(s=>s.id===scope.sessionId)?.project_id,
      ],invalidate,{flush:"sync"}),
      open(item,current){
        if(!current())return;
        if(!canOpenRestoredSession(item,scope.projects,scope.sessions))throw Error("请从侧栏重新打开会话。");
        // The active host publishes this navigation synchronously; no late
        // settings-page callback should reopen it after another choice.
        scope.selectSession(item.id);
      }
    };
    return ()=>h(ArchiveView,{host});
  }
});
