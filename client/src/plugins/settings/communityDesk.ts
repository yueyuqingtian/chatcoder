import { api } from "../../api/client";
import { reloadMicroApps, useMicroAppsStore } from "../../store/microapps";
import { CommunityDesk, type CommunityHost } from "../../../../frontend/src/core/community";

function bridge(): CommunityHost {
  const shell = window.chatcoderAPI;
  const external = (shell as { openExternal?: (url: string) => Promise<unknown> } | undefined)?.openExternal;
  return {
    readRepo: async () => {
      const settings = await api.getGlobalSettings();
      return { community_repo: settings.community_repo };
    },
    saveRepo: async value => {
      const settings = await api.setGlobalSettings({ community_repo: value });
      return { community_repo: settings.community_repo };
    },
    async root(refresh) {
      const prior = useMicroAppsStore.getState();
      if (refresh || !prior.loaded || prior.loading || !prior.libraryRoot) await reloadMicroApps(refresh);
      return useMicroAppsStore.getState().libraryRoot;
    },
    blocks: () => api.getCommunityBlocklist(),
    unblock: (kind, values) => api.updateCommunityBlocklist(kind === "users" ? { users: values } : { apps: values }),
    reveal: shell?.openPath ? path => shell.openPath!(path) : undefined,
    copy: navigator.clipboard?.writeText ? path => navigator.clipboard.writeText(path) : undefined,
    visit: external ? path => external("https://github.com/" + path) : undefined,
  };
}

// 同一渲染进程内跨设置页签的保存串行化；切换布局、卸载与刷新都不并发写入同一地址。
let instance: CommunityDesk | undefined;
export function communityDesk(): CommunityDesk {
  return instance ??= new CommunityDesk(bridge());
}
