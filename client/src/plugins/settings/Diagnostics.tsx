/** React 只负责既有设置路由与宿主服务。检查、操作及页面状态由 Vue 插件管理。 */
import { h } from "vue";
import { api } from "../../api/client";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { DiagnosticView } from "../../../../frontend/src/plugins/diagnostics";
import type { DiagnosticsHost } from "../../../../frontend/src/core/diagnostics";

const host: DiagnosticsHost = Object.freeze({
  analyze: api.runDiagnostics,
  clean: api.cleanupCheckpoints,
});

export default function Diagnostics() {
  return <NaiveHost node={h(WorkbenchTheme, null, { default: () => h(DiagnosticView, { host }) })} />;
}
