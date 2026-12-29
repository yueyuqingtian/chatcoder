/** 工作区选择只传路径，受控插件不依赖整个聊天仓库。 */
import { h } from "vue";
import { api } from "../../api/client";
import { useChatStore } from "../../store/chat";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { IndexLibrary } from "../../../../frontend/src/plugins/indexLibrary";
import type { IndexHost } from "../../../../frontend/src/core/indexLibrary";

const host: IndexHost = Object.freeze<IndexHost>({
  read: api.symbolIndexWorkspaces, search: api.symbolIndexSearch,
  enable: api.symbolIndexEnable, disable: api.symbolIndexDisable, rebuild: api.symbolIndexRebuild,
  events(submit) {
    const listener = (event: Event) => submit((event as CustomEvent<unknown>).detail);
    window.addEventListener("chatcoder:symbol-index-progress", listener);
    return () => window.removeEventListener("chatcoder:symbol-index-progress", listener);
  },
});

export default function Index() {
  const path = useChatStore(s => s.projects.find(p => p.id === s.currentProjectId)?.path);
  return <NaiveHost node={h(WorkbenchTheme, null, { default: () => h(IndexLibrary, { host, path }) })} />;
}
