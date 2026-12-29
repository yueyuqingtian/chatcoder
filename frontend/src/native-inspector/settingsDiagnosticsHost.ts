// 此设置插件独立按需加载；宿主适配器只转接能力，界面由对应的 Vue 单文件组件负责。
import { defineComponent, h } from "vue";
import { api } from "../../../client/src/api/client";
import type { DiagnosticsHost } from "../core/diagnostics";
import { DiagnosticView } from "../plugins/diagnostics";
import { scopeProp as props } from "../native-desk/contract";

export const diagnostics=defineComponent({
  name:"NativeDiagnostics",props,
  setup(){
    const host:DiagnosticsHost={
      analyze:api.runDiagnosticsWithInventory,clean:api.cleanupCheckpoints,
      async previewMigration(item){
        if(item.kind==="schedule"){
          const row=(await api.listScheduledTasks()).find(v=>v.id===item.id);
          if(row&&row.enabled===false)return [
            "会话 #"+row.session_id+" · Cron "+row.cron,
            "启用后，到达下一触发时间时可能调用模型并产生费用。",row.prompt];
        }else if(item.kind==="hook"){
          const row=(await api.listHooks()).find(v=>v.id===item.id);
          if(row&&row.enabled===false)return [
            "触发事件 "+row.event+" · "+(row.matcher||"全部匹配"),
            row.hook_type==="prompt"?"匹配时会将以下提示附加到请求。":"匹配时可能在本机运行以下命令。",
            row.hook_type==="prompt"?row.prompt||"":row.command];
        }else if(item.kind==="mcp"){
          const row=(await api.listMcpServers()).find(v=>v.id===item.id);
          if(row&&row.is_active===false){
            let location="";
            if(row.transport==="stdio")location=row.command||"";
            else if(row.url)location=new URL(row.url).origin;
            if(location)return ["连接方式 "+row.transport+" · "+row.name,location,
              "启用后可能启动本机进程或连接远程服务。请先在扩展管理中核对参数与授权。"];
          }
        }
        throw Error("配置已变化或无法读取，请重新检查。");
      },
      async confirmMigration(item){
        if(!item.review)throw Error("缺少当前配置的核对记录。");
        const enable={enabled:true,migration_review:item.review};
        const activate={is_active:true,migration_review:item.review};
        const saved=item.kind==="schedule"?await api.updateScheduledTask(item.id,enable):
          item.kind==="hook"?await api.updateHook(item.id,enable):
          item.kind==="mcp"?await api.updateMcpServer(item.id,activate):undefined;
        if(!saved||saved.id!==item.id||("is_active" in saved?saved.is_active:saved.enabled)!==true)
          throw Error("未收到启用回执，请重新检查。");
      },
    };
    return ()=>h(DiagnosticView,{host});
  }
});
