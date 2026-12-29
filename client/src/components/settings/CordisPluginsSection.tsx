/** dsh 第三方插件（plan-20261017-goal12 项 12，范围：只兼容第三方插件协议）。
 *
 * 安装：选择插件目录或 `npm pack` 生成的 .tgz，主进程校验清单（name / version / dsh.bundle.patch）后安装。
 * 启停：停用的插件保留安装目录，重新启用时重新加载；卸载会删除安装目录，先确认。
 * 插件集合变化时主进程广播 `cordis:changed`，本页订阅后即时刷新（无需重开页面）。
 * 含 dsh 客户端模块（dsh.client）的插件只运行宿主半，界面上会明确标注。 */
import { useMemo } from "react";
import "../../../../frontend/src/installed/cordis.css";
import type { useCordisDesk, DesktopPlugin } from "../../plugins/settings/useCordisDesk";
import { Button, Dialog, Switch, Tooltip } from "../ui";
import { IconBox, IconInfo, IconRefresh, IconTrash } from "../icons";
import { ConfirmDialog } from "../ConfirmDialog";

const BADGE: Record<DesktopPlugin["status"], string> = {
  loaded: "已启用",
  disabled: "已停用",
  failed: "加载失败",
  loading: "加载中",
};

export function CordisPluginsSection({ embedded = false, query = "", source }: {
  embedded?: boolean;
  query?: string;
  source:ReturnType<typeof useCordisDesk>;
}) {
  const { desk, list, action: busy, detail, pending: pendingUninstall } = source;
  const supported = desk.stage !== "desktop";
  const { notice, notifications: notes } = desk;
  const visible = useMemo(() => {
    const ids = new Set(desk.matches.map(item => item.id));
    return list.filter(item => ids.has(item.id));
  }, [list, desk.matches]);

  const loadedCount = list.filter((s) => s.status === "loaded").length;
  const failedCount = list.filter((s) => s.status === "failed").length;

  /** 标题右侧操作组：嵌入与非嵌入共用，避免两处按钮写法漂移 */
  const actions = supported ? (
    <div className="cx-plugins-actions">
      <Button variant="ghost" size="sm" icon={<IconRefresh size={13} />} loading={busy === "reload"}
        disabled={busy != null || !desk.canReload || desk.stage === "loading"} onClick={desk.reload}>
        重新加载
      </Button>
      <Button variant="secondary" size="sm" loading={busy === "install"} disabled={busy != null || !desk.canInstall}
        onClick={desk.install}>
        安装插件
      </Button>
    </div>
  ) : null;

  return (
    <div className={`cx-plugins${embedded ? " is-embedded" : ""}`}>
      {embedded ? (
        <div className="cx-plugins-head">
          <div className="cx-plugins-head-title">
            <span>第三方插件（dsh 协议）</span>
            <span className="cx-plugins-count">
              {!supported ? "仅桌面版" : list.length > 0 ? `已启用 ${loadedCount} / ${list.length}` : "未安装"}
            </span>
          </div>
          {actions}
        </div>
      ) : (
        <div className="settings-card-title cx-plugins-title">
          <span>第三方插件（dsh 协议）</span>
          {actions}
        </div>
      )}

      {notice && (
        <div className={`cx-plugins-notice is-${notice.error ? "error" : "ok"}`} role={notice.error ? "alert" : "status"}>
          {notice.text}
        </div>
      )}

      {desk.connector && (
        <div className="cc-dsh-connector" data-state={desk.connector.phase}>
          <div role="status">
            <strong>{desk.connector.title}</strong>
            {desk.connector.note && <small>{desk.connector.note}</small>}
          </div>
          <Button variant="secondary" size="sm" onClick={desk.connector.run} disabled={desk.connector.disabled}>
            {desk.connector.action}
          </Button>
        </div>
      )}
      {!supported ? (
        <div className={embedded ? "cx-plugins-blank" : "cx-plugins-empty"}>仅桌面版支持安装第三方插件。</div>
      ) : desk.stage === "error" ? (
        <div className="cx-plugins-empty" role="alert">未能读取插件列表。
          <Button variant="ghost" size="sm" disabled={!!busy} onClick={desk.retry}>重新读取</Button>
        </div>
      ) : desk.stage === "loading" ? (
        <div className="cx-plugins-blank" role="status">读取中…</div>
      ) : list.length === 0 ? (
        embedded ? (
          <div className="cx-plugins-blank">
            还没有安装第三方插件。点「安装插件」选择插件目录，或 <code>npm pack</code> 生成的 <code>.tgz</code> 包；
            安装前会检查与本软件的兼容性。
          </div>
        ) : (
          <div className="cx-plugins-empty">
            <IconBox size={15} />
            <span>
              还没有安装插件。选择 dsh 第三方插件的目录，或 <code>npm pack</code> 生成的 <code>.tgz</code> 包即可安装；
              安装前会检查它与本软件的兼容性。
            </span>
          </div>
        )
      ) : (
        <>
          {!embedded && (
            <div className="cx-plugins-summary">
              已启用 {loadedCount} 个{failedCount > 0 ? `，${failedCount} 个失败` : ""}
            </div>
          )}
          {embedded && visible.length === 0 ? (
            <div className="cx-plugins-blank">没有匹配「{query.trim()}」的第三方插件。</div>
          ) : embedded ? (
            /* 嵌入「设置 → 拓展」：与已安装行同一套结构与类名——36px 类型瓦片、
               徽标胶囊、说明行、悬停显现的图标操作 + 右侧开关，两种来源条目视觉一致。 */
            <div className="inst-list">
              {visible.map((s) => (
                <div key={s.id} className="inst-row">
                  {/* 可点区只包住图标与文字：行内右侧留白不响应点击 */}
                  <div
                    className="inst-hit"
                    role="button"
                    tabIndex={0}
                    onClick={() => desk.details(s.id)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); desk.details(s.id); }
                    }}
                  >
                    <span className="inst-tile" data-kind="plugin"><IconBox size={16} /></span>
                    <div className="inst-main">
                      <div className="inst-name">
                        <span className="inst-name-text">{s.name}</span>
                        {s.version && <span className="sb-badge">{`v${s.version}`}</span>}
                        <span className={`sb-badge cx-sb-status is-${s.status}`}>{BADGE[s.status]}</span>
                        {s.hasClient && (
                          <Tooltip title="该插件含 dsh 客户端模块，本软件只运行宿主半">
                            <span className="sb-badge">含界面模块</span>
                          </Tooltip>
                        )}
                      </div>
                      <div className={"inst-desc" + (s.description ? "" : " is-empty")}>
                        {s.description || "暂无说明"}
                      </div>
                      {s.error && <div className="cx-plugin-error">{s.error}</div>}
                      {s.warnings?.map((w) => <div key={w} className="cx-plugin-warn">{w}</div>)}
                    </div>
                  </div>
                  <div className="inst-actions">
                    <span className="sb-hover-actions">
                      <Tooltip title="查看详情">
                        <button type="button" className="ui-icon-btn size-xs" aria-label="查看详情"
                          onClick={() => desk.details(s.id)}>
                          <IconInfo size={14} />
                        </button>
                      </Tooltip>
                      <Tooltip title="卸载">
                        <button type="button" className="ui-icon-btn size-xs tone-danger" aria-label={`卸载 ${s.name}`}
                          disabled={!source.canRemoveRow(s.id)} onClick={() => source.askRemoveRow(s.id)}>
                          <IconTrash size={14} />
                        </button>
                      </Tooltip>
                    </span>
                    <Switch
                      checked={s.status !== "disabled"}
                      disabled={busy != null || !desk.canSwitch(s.id)}
                      onChange={(v) => desk.change(s.id, v)}
                      aria-label={`${s.name} 启用状态`}
                    />
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="cx-plugin-list">
              {visible.map((s) => (
                <div key={s.id} className={`cx-plugin-row is-${s.status}`}>
                  <div className="cx-plugin-main">
                    <div className="cx-plugin-title">
                      <span className="cx-plugin-name">{s.name}</span>
                      {s.version && <span className="cx-plugin-version">v{s.version}</span>}
                      {s.hasClient && (
                        <Tooltip title="该插件含 dsh 客户端模块，本软件只运行宿主半">
                          <span className="cx-plugin-tag">含界面模块</span>
                        </Tooltip>
                      )}
                      <span className={`cx-plugin-badge is-${s.status}`}>{BADGE[s.status]}</span>
                    </div>
                    {s.description && <div className="cx-plugin-desc">{s.description}</div>}
                    {s.error && <div className="cx-plugin-error">{s.error}</div>}
                    {s.warnings?.map((w) => <div key={w} className="cx-plugin-warn">{w}</div>)}
                  </div>
                  <div className="cx-plugin-actions">
                    <Switch
                      checked={s.status !== "disabled"}
                      disabled={busy != null || !desk.canSwitch(s.id)}
                      onChange={(v) => desk.change(s.id, v)}
                      aria-label={`${s.name} 启用状态`}
                    />
                    <Button variant="danger-ghost" size="sm" disabled={!source.canRemoveRow(s.id)}
                      onClick={() => source.askRemoveRow(s.id)}>
                      卸载
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}

      {notes.length > 0 && (
        <div className="cx-plugin-notes">
          <div className="cx-plugins-summary">插件消息</div>
          {notes.slice(0, 8).map((n, i) => (
            <div key={`${n.plugin}-${i}`} className="cx-plugin-note">
              <span className="cx-plugin-note-who">{n.plugin}</span>
              <span className="cx-plugin-note-text">{n.message}</span>
            </div>
          ))}
        </div>
      )}

      {/* 条目详情：与「已安装」行同一套浮层与字段，第三方插件也能查看版本与安装目录 */}
      <Dialog
        open={detail != null}
        onClose={source.close}
        title={
          detail ? (
            <span className="inst-detail-title">
              <span className="inst-tile" data-kind="plugin"><IconBox size={16} /></span>
              <span>{detail.name}</span>
              <span className="inst-kind">插件</span>
            </span>
          ) : "详情"
        }
        subtitle={detail ? `第三方插件（dsh 协议） · ${detail.name}` : undefined}
        width={560}
        footer={detail ? (
          <>
            <button
              className="btn btn-ghost btn-sm"
              disabled={busy != null || !desk.canSwitch(detail.id)}
              onClick={() => desk.change(detail.id, detail.status === "disabled")}
            >
              {detail.status === "disabled" ? "启用" : "停用"}
            </button>
            <button className="btn btn-danger-ghost btn-sm"
              disabled={!source.canRemove} onClick={source.askRemove}>
              <IconTrash size={12} /> 卸载
            </button>
          </>
        ) : null}
      >
        {detail && (
          <div className="inst-detail">
            <p className="inst-detail-desc">{detail.description || "暂无说明"}</p>
            <div className="inst-detail-facts">
              <div className="inst-fact">
                <span className="inst-fact-k">状态</span>
                <span className="inst-fact-v">{BADGE[detail.status]}</span>
              </div>
              {detail.version && (
                <div className="inst-fact">
                  <span className="inst-fact-k">版本</span>
                  <span className="inst-fact-v mono">v{detail.version}</span>
                </div>
              )}
              <div className="inst-fact">
                <span className="inst-fact-k">来源</span>
                <span className="inst-fact-v">第三方插件（dsh 协议）</span>
              </div>
              <div className="inst-fact">
                <span className="inst-fact-k">本机位置</span>
                <span className="inst-fact-v mono">{detail.dir}</span>
              </div>
              {detail.hasClient && (
                <div className="inst-fact">
                  <span className="inst-fact-k">界面模块</span>
                  <span className="inst-fact-v">含 dsh 客户端模块，本软件只运行宿主半</span>
                </div>
              )}
            </div>
            {detail.error && <div className="cx-plugin-error">{detail.error}</div>}
            {detail.warnings?.map((w) => <div key={w} className="cx-plugin-warn">{w}</div>)}
            {notice?.error && <p role="alert">{notice.text}</p>}
          </div>
        )}
      </Dialog>

      <ConfirmDialog
        open={pendingUninstall != null}
        title="卸载插件"
        message={pendingUninstall ? `将删除插件「${pendingUninstall.name}」的安装目录，之后需要重新安装才能使用。确定卸载吗？` : ""}
        confirmLabel="卸载"
        danger
        busy={busy === "remove"}
        onCancel={source.cancel}
        onConfirm={source.remove}
      />
    </div>
  );
}
