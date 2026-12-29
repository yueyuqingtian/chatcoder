/** 两个布局共用的详情、导入、数据库配置和移除确认。 */
import { api } from "../../api/client";
import { ConfirmDialog } from "../ConfirmDialog";
import { Modal } from "../Modal";
import { Input } from "../ui";
import { IconPlus,IconRefresh,IconTrash } from "../icons";
import { ActionDialogs } from "./MarketPanel";
import { DatabaseConnectionsPanel } from "./DatabaseConnectionsPanel";
import type { useInstalledPanelInventory } from "./InstalledPanel.Inventory";
import { InstIcon,KIND_META,SOURCE_LABEL,notify } from "./InstalledPanel.shared";

export function InstalledDialogs({source,inspector,repository,render}:{
  source:ReturnType<typeof useInstalledPanelInventory>;
  inspector?:React.ReactNode;repository?:React.ReactNode;
  render?:React.ComponentProps<typeof ActionDialogs>["render"];
}){
  const {
    busy,dropTarget,setDropTarget,detail,setDetail,dialog,setDialog,configServer,setConfigServer,
    repoOpen,setRepoOpen,repos,repoUrl,setRepoUrl,repoBusy,setRepoBusy,repoSkills,setRepoSkills,
    load,toggleEnabled,requestToggle,activation,setActivation,doRemove,loadRepos,
  }=source;
  return <>
      {/* 内置连接器配置（数据库连接）——保留原有专属配置面板 */}
      <Modal
        open={configServer !== null}
        onClose={() => setConfigServer(null)}
        title={configServer?.name === "database" ? "数据库连接配置" : "连接器配置"}
        /* 内置的数据库连接器，其描述已在主卡片中展示，标题栏不再重复 */
        subtitle={configServer?.name === "database" ? undefined : (configServer?.description || undefined)}
        width={860}
      >
        {configServer?.name === "database" && <DatabaseConnectionsPanel server={configServer} />}
      </Modal>

      {/* 技能仓库：添加 / 同步 / 按需导入 / 移除（保留现有技能仓库导入方式） */}
      {repository!==undefined?repository:<Modal
        open={repoOpen}
        onClose={() => { setRepoOpen(false); setRepoSkills(null); }}
        title="技能仓库"
        subtitle="添加云端技能仓库（Git），同步后可按需导入其中的技能"
        width={680}
      >
        <div className="inst-repo">
          <div className="inst-repo-add">
            <Input
              placeholder="https://github.com/user/skills.git"
              value={repoUrl}
              onChange={(e) => setRepoUrl(e.target.value)}
              aria-label="技能仓库地址"
            />
            <button
              className="btn btn-primary btn-sm"
              disabled={!repoUrl.trim() || repoBusy !== null}
              onClick={async () => {
                setRepoBusy("add");
                try { await api.createSkillRepo({ url: repoUrl.trim() }); setRepoUrl(""); await loadRepos(); }
                catch (e) { notify(String(e)); }
                finally { setRepoBusy(null); }
              }}
            >
              <IconPlus size={13} /> 添加
            </button>
          </div>
          {repos.length === 0 && <div className="inst-empty">暂无技能仓库</div>}
          {repos.length > 0 && (
            <div className="settings-resource-list">
              {repos.map((r) => (
                <div key={r.id} className="inst-repo-row">
                  <div className="inst-repo-main">
                    <div className="inst-repo-name">{r.name}</div>
                    <div className="inst-repo-url">{r.url}</div>
                  </div>
                  <button
                    className="btn btn-ghost btn-xs"
                    disabled={repoBusy !== null}
                    onClick={async () => {
                      setRepoBusy(r.id);
                      try {
                        const res = await api.syncSkillRepo(r.id);
                        setRepoSkills({ repoId: r.id, skills: res.skills });
                        notify(`已同步「${r.name}」，可导入 ${res.skills.length} 个技能`);
                      } catch (e) { notify(String(e)); }
                      finally { setRepoBusy(null); }
                    }}
                  >
                    <IconRefresh size={12} /> {repoBusy === r.id ? "同步中…" : "同步"}
                  </button>
                  <button
                    className="btn btn-ghost btn-xs"
                    aria-label="移除仓库"
                    disabled={repoBusy !== null}
                    onClick={async () => {
                      setRepoBusy(r.id);
                      try {
                        await api.deleteSkillRepo(r.id);
                        await loadRepos();
                        if (repoSkills?.repoId === r.id) setRepoSkills(null);
                      } catch (e) { notify(String(e)); }
                      finally { setRepoBusy(null); }
                    }}
                  >
                    <IconTrash size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
          {repoSkills && (
            <div className="inst-repo-skills">
              <div className="inst-group-title">可导入技能（{repoSkills.skills.length}）</div>
              {repoSkills.skills.length > 0 && (
                <div className="settings-resource-list">
                  {repoSkills.skills.map((s) => (
                    <div key={s.name} className="inst-repo-skill">
                      <div className="inst-main">
                        <div className="inst-name">{s.display_name || s.name}</div>
                        {s.description && <div className="inst-desc">{s.description}</div>}
                      </div>
                      <button
                        className="btn btn-primary btn-xs"
                        disabled={repoBusy !== null}
                        onClick={async () => {
                          setRepoBusy(s.name);
                          try {
                            await api.importRepoSkill(repoSkills.repoId, s.name);
                            await load();
                            notify(`已导入技能「${s.display_name || s.name}」`);
                          } catch (e) { notify(String(e)); }
                          finally { setRepoBusy(null); }
                        }}
                      >
                        导入
                      </button>
                    </div>
                  ))}
                </div>
              )}
              {repoSkills.skills.length === 0 && <div className="inst-empty">该仓库未发现可导入技能</div>}
            </div>
          )}
        </div>
      </Modal>}

      <ActionDialogs
        render={render}
        which={dialog}
        onClose={() => setDialog(null)}
        onDone={async () => { setDialog(null); await load(); }}
      />

      {/* 已安装条目详情（plan-284-1450）：此前行不可点，用户看不到来源/落盘位置与开关状态 */}
      {inspector!==undefined?inspector:<Modal
        open={detail !== null}
        onClose={() => setDetail(null)}
        title={
          detail ? (
            <span className="inst-detail-title">
              <InstIcon name={detail.name} displayName={detail.displayName} iconUrl={detail.iconUrl} size={30} />
              <span>{detail.displayName}</span>
              <span className="inst-kind">{KIND_META[detail.kind].label}</span>
            </span>
          ) : (
            "详情"
          )
        }
        subtitle={detail
          ? [SOURCE_LABEL[detail.source] || detail.source || "其他", detail.name].filter(Boolean).join(" · ")
          : undefined}
        width={560}
        footer={
          detail ? (
            <>
              {/* plan-693-2868（P4b）：微应用没有启停语义，详情里也不给「启用/停用」按钮 */}
              {detail.kind !== "microapp" && (
                <button
                  className="btn btn-ghost btn-sm"
                  disabled={busy!==null||source.loading}
                  onClick={() => requestToggle(detail)}
                >
                  {detail.enabled ? "停用" : "启用"}
                </button>
              )}
              {/* 内置连接器/技能与外置微应用均不提供删除 */}
              {!detail.external && detail.source !== "builtin" && (
                <button
                  className="btn btn-danger-ghost btn-sm"
                  disabled={busy!==null||source.loading}
                  onClick={() => { setDropTarget(detail); setDetail(null); }}
                >
                  <IconTrash size={12} /> {detail.kind === "plugin" ? "卸载" : "删除"}
                </button>
              )}
            </>
          ) : null
        }
      >
        {detail && (
          <div className="inst-detail">
            <p className="inst-detail-desc">{detail.description || "暂无说明"}</p>
            <div className="inst-detail-facts">
              <div className="inst-fact">
                <span className="inst-fact-k">状态</span>
                {/* 微应用没有启用/停用两态：说「已安装即可用」，避免用户去找开关 */}
                <span className="inst-fact-v">
                  {detail.kind === "microapp" ? "已安装（装上即可用）" : detail.enabled ? "已启用" : "已停用"}
                </span>
              </div>
              <div className="inst-fact">
                <span className="inst-fact-k">来源</span>
                <span className="inst-fact-v">{SOURCE_LABEL[detail.source] || detail.source || "其他"}</span>
              </div>
              <div className="inst-fact">
                <span className="inst-fact-k">标识</span>
                <span className="inst-fact-v mono">{detail.name}</span>
              </div>
              {detail.path && (
                <div className="inst-fact">
                  <span className="inst-fact-k">{detail.kind === "connector" ? "连接" : "本机位置"}</span>
                  <span className="inst-fact-v mono">{detail.path}</span>
                </div>
              )}
            </div>
          </div>
        )}
      </Modal>}

      <ConfirmDialog open={!!activation} title={activation?.kind==="plugin"?"启用插件":"启用连接器"}
        message={activation?.kind==="plugin"
          ?`启用「${activation.displayName}」会同时开启它提供的技能和连接器。连接器可能启动本地服务或访问网络。`
          :`启用连接器「${activation?.displayName}」可能启动本地服务或访问网络。`}
        confirmLabel="继续" onCancel={()=>setActivation(null)}
        onConfirm={()=>{
          setActivation(null);
          if(activation)void toggleEnabled(activation);
        }}/>
      <ConfirmDialog
        open={dropTarget !== null}
        title={
          dropTarget?.kind === "plugin" ? "卸载插件"
            : dropTarget?.kind === "skill" ? "删除技能"
              : dropTarget?.kind === "microapp" ? "移除微应用" : "删除连接器"
        }
        message={
          dropTarget?.kind === "plugin"
            ? `将移除插件「${dropTarget?.displayName}」的本地文件，并注销它提供的技能和连接器。\n\n此操作不可恢复（可重新安装）。`
            // plan-693-2868（P4b）：列表行的移除 = 删掉该 appId 的全部版本（version="all"），
            // 弹窗必须写明这一点——否则用户以为只删了当前版本。
            : dropTarget?.kind === "microapp"
              ? `将从微应用库删除「${dropTarget?.displayName}」，**会删除该微应用的所有版本**，其中包含本地改动。\n\n此操作不可恢复（可重新导入或从社区重新安装）。`
              : `将删除「${dropTarget?.displayName}」。\n\n此操作不可恢复。`
        }
        confirmLabel={dropTarget?.kind === "plugin" ? "卸载" : dropTarget?.kind === "microapp" ? "移除" : "删除"}
        danger
        onCancel={() => setDropTarget(null)}
        onConfirm={() => void doRemove()}
      />
  </>;
}
