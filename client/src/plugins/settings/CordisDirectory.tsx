/** plan-20261216-extensions：桌面 API 只留在宿主，目录行与分页是可卸载的 Vue 插件。 */
import { useSyncExternalStore } from "react";
import { h } from "vue";
import { installGroup } from "../../../../frontend/src/core/plugins";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { CordisInventory, statusLabel } from "../../../../frontend/src/installed/CordisInventory";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { Dialog, Button } from "../../components/ui";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import type { useCordisDesk } from "./useCordisDesk";
import { useClientConfiguration } from "../dsh/Configuration";

const pages = installGroup("workbench.extensions.dsh", { directory: CordisInventory });
if (import.meta.hot) import.meta.hot.dispose(pages.dispose);

type Source = ReturnType<typeof useCordisDesk>;
export function CordisDirectory({ source }: { source: Source }) {
  useSyncExternalStore(pages.subscribe, pages.version);
  const List = pages.get("directory") ?? CordisInventory;
  const { desk, detail, pending } = source;
  const busy = desk.busy;
  const unavailable = busy || !detail || !desk.canSwitch(detail.id) || detail.status === "loading";
  const prefs = useClientConfiguration(detail, desk.stage === "ready" ? source.list : []);
  const node = h(WorkbenchTheme, null, { default: () => h(List, {
    view: desk, size: prefs.size, sections: prefs.sections,
  }) });
  return <>
    <NaiveHost node={node} />
    {prefs.error && <p role="alert">界面设置暂时不可用，仍可查看插件。</p>}
    <Dialog open={!!detail} onClose={source.close} width={560}
      title={detail?.name || "插件详情"} subtitle="第三方插件（DSH）"
      footer={detail ? <>
        {prefs.configs.map(item => <Button key={item.id} size="sm" onClick={item.open}>{item.label}</Button>)}
        <Button size="sm" variant="outline" disabled={unavailable}
          onClick={() => desk.change(detail.id, detail.status === "disabled")}>
          {detail.status === "disabled" ? "启用" : "停用"}
        </Button>
        <Button size="sm" variant="danger-ghost" disabled={!source.canRemove} onClick={source.askRemove}>
          卸载
        </Button>
      </> : null}>
      {detail && <div className="inst-detail">
        <p className="inst-detail-desc">{detail.description || "暂无说明"}</p>
        <div className="inst-detail-facts">
          {[
            ["状态", statusLabel[detail.status]],
            ["版本", detail.version ? "v" + detail.version : "未提供"],
            ["安装位置", detail.dir || "未提供"],
            ["界面模块", detail.hasClient ?
              (detail.clientPlatform || "未知平台") + " · 已识别，不自动运行该包的界面代码" : "无"],
          ].map(([key, value]) => <div className="inst-fact" key={key}>
            <span className="inst-fact-k">{key}</span>
            <span className="inst-fact-v">{value}</span>
          </div>)}
        </div>
        {detail.error && <p className="cx-plugin-error">{detail.error}</p>}
        {detail.warnings.map((message, i) => <p className="cx-plugin-warn" key={i}>{message}</p>)}
        {desk.notice?.error && <p role="alert">{desk.notice.text}</p>}
      </div>}
    </Dialog>
    {prefs.dialog}
    <ConfirmDialog open={!!pending} title="卸载插件"
      message={pending ? "将删除插件「" + pending.name + "」的安装目录，之后需要重新安装才能使用。确定卸载吗？" : ""}
      confirmLabel="卸载" danger busy={busy} onCancel={source.cancel} onConfirm={source.remove}/>
  </>;
}
