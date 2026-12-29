/** 设置中心：模型设置（plan-248-1258 M2.5 重写，参照 zcode 双栏布局）。
 *
 * 布局：左侧供应商列表（内置/自定义分组 + 启用状态点 + 凭据数），
 *       右侧详情面板：名称/启用状态、Base URL、API 格式、凭据管理（多 Key/多账号）、
 *       代理配置（跟随全局/自定义/直连）、模型列表。
 *
 * 相对旧版（手风琴列表）的改进：
 * - 一屏内完成「选供应商 → 改配置 → 管凭据/模型」，不再层层展开；
 * - 多凭据（多 API Key / 多登录账号）自动轮询，一个失败自动切下一个；
 * - workbuddy 账号可查看积分余额、刷新、一键「Buddy 加油站」签到；
 * - 每供应商可选独立代理（自定义地址）或跟随全局 / 直连。
 */
import { api } from "../../api/client";
import { IconRefresh, IconPlus, IconTrash, IconPencil, IconSearch, IconMoreHorizontal } from "../icons";
import { ConfirmDialog } from "../ConfirmDialog";
import { Button, Checkbox, Collapse, Empty, IconButton, Input, Menu, PageActions, Switch, Tag } from "../ui";
import { Sw } from "./shared";
import { ProviderSideList } from "./ProviderSideList";
import { ProviderAvatar } from "./ProviderAvatar";
import { OAUTH_FORMATS } from "../chat/modelGroups";
import { useModelsPanelOperations } from "./ModelsPanel.Operations";
import { API_FORMAT_LABEL, CredentialFormModal, notify, patchProviderLocal, statusDotClass } from "./ModelsPanel.shared";
import { ModelFormModal, ProviderFormModal, ScanModelsModal } from "./ModelsPanel.forms";
import { BatchModelsModal } from "./ModelsPanel.batch";
import { ProviderConnection } from "./ModelsPanel.Connection";

export function ModelsPanel() {
  const fromOperations = useModelsPanelOperations();
  const { togglePickModel, batchMoreEntries, patchProvider } = fromOperations;
  const {
    providers, setProviders, independentModels, selectedId, setSelectedId, providerModels, setProviderModels,
    detailLoading, detailProviderId, detailScrollRef, detailCache, showProviderForm, setShowProviderForm,
    editingProvider, setEditingProvider, scanningProvider, setScanningProvider, editingModel, setEditingModel,
    targetProviderForModel, setTargetProviderForModel, showModelForm, setShowModelForm,
    showCredForm, setShowCredForm, editingCred, setEditingCred, batchMode, selectedModelIds, batchQuery,
    setBatchQuery, showBatchModal, setShowBatchModal, batchShiftRef, confirmDialog, setConfirmDialog,
    renamingName, setRenamingName, renameBaseRef, renameCancelledRef, closeConfirm, load, selected, isOAuth,
    hasSideList, loadDetail, visibleProviderModels, selectedBatchModels, allVisibleSelected, someVisibleSelected,
    toggleBatchMode, toggleSelectAllVisible,
  } = fromOperations.fromProvider;

  return (
    <div className="models-page">
      {/* plan-114-450：页头交还 PageShell（统一标题字号与间距），页面改为填充式——卡片撑满剩余高度，
          左右两列各自在卡片内滚动（此前 80vh 定高，滚动条悬在卡片内侧无留白，用户觉得怪异） */}
      <PageActions>
        {/* plan-537-2245：刷新必须刷到底——此前只 load()（供应商列表 + 独立模型），
            而详情由 selectedId 变化驱动，选中项没变就永远不重拉；即便重拉也会命中
            detailCache 直接返回旧缓存。所以补一次强制、静默的详情刷新：
            force 绕过缓存，silent 不切 loading 态（避免整块闪一下）。 */}
        <Button variant="secondary" size="sm" icon={<IconRefresh size={13} />} onClick={async () => {
          await load();
          await loadDetail(selected, true, true);
        }}>刷新</Button>
        <Button variant="primary" size="sm" icon={<IconPlus size={13} />} onClick={() => { setEditingProvider(null); setShowProviderForm(true); }}>添加供应商</Button>
      </PageActions>

      <div className={"models-body" + (hasSideList ? "" : " is-empty")}>
        {/* 左：供应商列表（plan-41-225：无分组标题 + 拖拽排序）；添加入口只在顶部工具栏保留一处。
            完全空态时整列不渲染，卡片收成单列，由右侧空态独占引导。 */}
        {hasSideList && (
          <ProviderSideList
            providers={providers}
            independentModels={independentModels}
            selectedId={selectedId}
            statusDotClass={statusDotClass}
            oauthFormats={OAUTH_FORMATS}
            onSelect={setSelectedId}
            onLocalReorder={setProviders}
          />
        )}

        {/* 右：详情 */}
        <section className="models-detail" ref={detailScrollRef}>
          {!selected ? (
            <div className="models-detail-empty">
              {/* 文案按「有没有可选的供应商」判定：独立模型行是 static 不可点击的，
                  提示「选择左侧供应商」会指向不存在的操作。 */}
              <Empty size="lg" title={hasSideList ? "选择左侧供应商查看配置" : "还没有模型供应商"}
                desc="添加供应商并填好 URL / Key，嗒嗒就能用它来回答你"
                action={<Button variant="primary" size="sm" icon={<IconPlus size={13} />} onClick={() => { setEditingProvider(null); setShowProviderForm(true); }}>添加供应商</Button>} />
            </div>
          ) : (
            <>
              {detailLoading && detailProviderId === selected.id && (
                <div className="models-detail-loading" aria-live="polite">正在加载供应商配置…</div>
              )}
              <div className="models-detail-head">
                <ProviderAvatar name={selected.name} size={36} muted={!selected.is_active} />
                {/* plan-41-225（右列照图）：名称常态是「标题 + 铅笔」，点铅笔才进入编辑——
                    常驻输入框会让人误以为必须立刻改；「像标题、点铅笔才编辑」是通用心智。 */}
                <div className="models-detail-title">
                <div className="models-detail-title-row">
                {renamingName ? (
                  <input
                    className="models-name-input"
                    autoFocus
                    value={selected.name}
                    onChange={(e) => patchProviderLocal(setProviders, selected.id, e.target.value, "name")}
                    onBlur={(e) => {
                      setRenamingName(false);
                      // plan-537-2245：Esc 已回滚并退出编辑，卸载引发的这次 blur 不能再提交
                      if (renameCancelledRef.current) { renameCancelledRef.current = false; return; }
                      // 空值兜底用进入编辑前的快照：此前写的是 selected.name，但它已被 onChange 改成空串，
                      // 兜底失效 → 清空输入后失焦会把名称存成空。
                      const base = renameBaseRef.current || selected.name;
                      patchProvider(selected.id, { name: e.target.value.trim() || base });
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") { e.preventDefault(); (e.target as HTMLInputElement).blur(); }
                      if (e.key === "Escape") {
                        e.preventDefault();
                        // plan-537-2245：按快照把 providers 里的名称还原——不回滚的话标题与左列
                        // 会停在一个从未保存过的名字上（刷新后又变回去，看着像"没保存"）。
                        const base = renameBaseRef.current;
                        if (base && base !== selected.name) {
                          patchProviderLocal(setProviders, selected.id, base, "name");
                        }
                        renameCancelledRef.current = true;
                        setRenamingName(false);
                      }
                    }}
                    aria-label="供应商名称"
                  />
                ) : (
                  <>
                    <span className="models-detail-name">{selected.name}</span>
                    <IconButton size="xs" title="重命名" icon={<IconPencil size={13} />} onClick={() => {
                      renameBaseRef.current = selected.name;
                      renameCancelledRef.current = false;
                      setRenamingName(true);
                    }} />
                  </>
                )}
                </div>
                <div className="models-detail-sub">
                  {API_FORMAT_LABEL[selected.api_format] || selected.api_format} · {providerModels.length} 个模型
                  {!selected.is_active && " · 已禁用"}
                </div>
                </div>
                {/* plan-114-450：启用状态改为一个开关（此前「状态胶囊 + 文字链接」两个元素表达同一件事） */}
                <div className="models-detail-actions">
                  <Switch checked={selected.is_active} onChange={(v) => patchProvider(selected.id, { is_active: v })} aria-label="启用该供应商" />
                  <IconButton size="sm" tone="danger" title="删除供应商" icon={<IconTrash size={14} />} onClick={() => setConfirmDialog({
                    open: true,
                    title: "删除供应商",
                    message: `删除供应商「${selected.name}」及其下所有模型与凭据？`,
                    danger: true,
                    onConfirm: async () => {
                      closeConfirm();
                      try { await api.deleteProvider(selected.id); await load(); } catch (e) { notify(String(e)); }
                    },
                  })} />
                </div>
              </div>

              <ProviderConnection operations={fromOperations} />

              {/* 模型列表 */}
              <div className="models-section">
                <div className="models-section-title">
                  <span>模型 <span className="models-count">{providerModels.length}</span></span>
                  <div className="models-section-head-actions">
                    {providerModels.length > 0 && (
                      <Button
                        variant={batchMode ? "secondary" : "ghost"}
                        size="xs"
                        onClick={toggleBatchMode}
                      >
                        {batchMode ? "退出批量" : "批量管理"}
                      </Button>
                    )}
                    {!isOAuth && <Button variant="secondary" size="xs" icon={<IconRefresh size={12} />} onClick={() => setScanningProvider(selected)}>扫描模型</Button>}
                  </div>
                </div>
                <div className="models-model-list">
                  {/* plan-20261123-ux-fixes：批量管理工具条（收进 Collapse 平滑展开；危险批量删除收进更多 Menu） */}
                  <Collapse open={batchMode && providerModels.length > 0}>
                    <div className="models-batch-bar">
                      <div className="models-batch-bar-row">
                        <Checkbox
                          checked={allVisibleSelected}
                          indeterminate={someVisibleSelected}
                          onChange={toggleSelectAllVisible}
                          label={
                            <span className="models-batch-picked-count">
                              已选 {selectedModelIds.size} / {providerModels.length}
                            </span>
                          }
                          aria-label="全选当前显示模型"
                        />
                        <div className="models-batch-bar-actions">
                          <Button
                            variant="primary"
                            size="xs"
                            disabled={selectedModelIds.size === 0}
                            onClick={() => setShowBatchModal(true)}
                          >
                            批量配置{selectedModelIds.size > 0 ? `（${selectedModelIds.size}）` : ""}
                          </Button>
                          <Menu
                            align="end"
                            entries={batchMoreEntries}
                            trigger={
                              <IconButton
                                size="xs"
                                icon={<IconMoreHorizontal size={14} />}
                                title="更多批量操作"
                                aria-label="更多批量操作"
                              />
                            }
                          />
                        </div>
                      </div>
                      {providerModels.length > 6 && (
                        <Input
                          size="sm"
                          clearable
                          prefix={<IconSearch size={12} />}
                          value={batchQuery}
                          onChange={(e) => setBatchQuery(e.target.value)}
                          placeholder="筛选模型名（可配合全选快速批量勾选，按住 Shift 可连选）…"
                          aria-label="筛选模型"
                        />
                      )}
                    </div>
                  </Collapse>

                  {visibleProviderModels.map((m, idx) => {
                    const picked = batchMode && selectedModelIds.has(m.id);
                    return (
                    <div
                      key={m.id}
                      className={"models-model-item" + (batchMode ? " is-batch" : "") + (picked ? " is-picked" : "")}
                      onClick={batchMode ? (e) => togglePickModel(m.id, idx, e.shiftKey) : undefined}
                    >
                      {batchMode && (
                        <span
                          className="models-model-check"
                          onPointerDown={(e) => { batchShiftRef.current = e.shiftKey; }}
                          onClick={(e) => e.stopPropagation()}
                        >
                          <Checkbox
                            checked={picked}
                            onChange={() => {
                              togglePickModel(m.id, idx, batchShiftRef.current);
                              batchShiftRef.current = false;
                            }}
                            aria-label={`选择 ${m.name}`}
                          />
                        </span>
                      )}
                      <div className="models-model-main">
                        <div className="models-model-name">{m.name}</div>
                        {/* plan-114-450：标签统一为 Tag；没有任何标签时不渲染该行，行高由 min-height 保底（不随有无标签跳变） */}
                        {(m.context_window || m.trae_max_context || m.trae_consumption_rate || m.is_multimodal || (m.reasoning_efforts?.length ?? 0) > 0 || (m.api_format === "trae" && m.trae_available === false)) ? (
                          <div className="models-model-desc">
                            {m.context_window ? <Tag>{m.context_window} tokens</Tag> : null}
                            {m.trae_max_context ? <Tag>max {m.trae_max_context}</Tag> : null}
                            {m.trae_consumption_rate ? <Tag>消耗 ×{m.trae_consumption_rate}</Tag> : null}
                            {m.api_format === "trae" && m.trae_available === false && <Tag>不可用</Tag>}
                            {m.is_multimodal && <Tag>多模态</Tag>}
                            {(m.reasoning_efforts?.length ?? 0) > 0 && <Tag>思考 {m.reasoning_efforts.join(" / ")}</Tag>}
                          </div>
                        ) : null}
                      </div>
                      <div className="models-model-actions" onClick={(e) => { if (batchMode) e.stopPropagation(); }}>
                        {/* plan-114-450：编辑/删除悬停显示（固定槽位只切透明度），开关常驻在最右 */}
                        <span className="ui-row-hover">
                        <IconButton size="xs" title="编辑模型" icon={<IconPencil size={13} />} onClick={() => { setEditingModel(m); setTargetProviderForModel(selected); setShowModelForm(true); }} />
                        <IconButton size="xs" tone="danger" title="删除模型" icon={<IconTrash size={13} />} onClick={() => setConfirmDialog({
                          open: true,
                          title: "删除模型",
                          message: `删除模型「${m.name}」？`,
                          danger: true,
                          onConfirm: async () => {
                            closeConfirm();
                            try { await api.deleteModel(m.id); await loadDetail(selected, true, true); } catch (e) { notify(String(e)); }
                          },
                        })} />
                        </span>
                        <Sw checked={m.is_active} onChange={async (v) => {
                          const prevActive = m.is_active;
                          setProviderModels((prev) => prev.map((row) => (row.id === m.id ? { ...row, is_active: v } : row)));
                          try {
                            await api.updateModel(m.id, { is_active: v });
                            await loadDetail(selected, true, true);
                          } catch (e) {
                            setProviderModels((prev) => prev.map((row) => (row.id === m.id ? { ...row, is_active: prevActive } : row)));
                            notify(String(e));
                          }
                        }} />
                      </div>
                    </div>
                    );
                  })}
                  {batchMode && providerModels.length > 0 && visibleProviderModels.length === 0 && (
                    <Empty size="sm" title="没有匹配的模型" desc="尝试清空筛选关键字" />
                  )}
                  {providerModels.length === 0 && (
                    <Empty size="sm" title="还没有模型" desc={isOAuth ? "先登录账号，再点「同步模型」" : "点「扫描模型」自动获取，或在下方手动添加"} />
                  )}
                  {/* plan-114-450：添加入口是列表的最后一行（通宽、与模型行同高），此前是列表内部左对齐的虚线小按钮，贴边且与行不对齐 */}
                  <button
                    type="button"
                    className="models-add-row"
                    onClick={() => { setTargetProviderForModel(selected); setEditingModel(null); setShowModelForm(true); }}
                  >
                    <span className="models-add-row-ic" aria-hidden><IconPlus size={13} /></span> 添加模型
                  </button>
                </div>
              </div>
            </>
          )}
        </section>
      </div>

      <ProviderFormModal open={showProviderForm} editing={editingProvider} onClose={() => setShowProviderForm(false)} onSaved={load} />
      <ScanModelsModal open={!!scanningProvider} provider={scanningProvider} onClose={() => setScanningProvider(null)} onSaved={async () => { await load(); await loadDetail(selected, true, true); }} />
      <ModelFormModal open={showModelForm} editing={editingModel} targetProvider={targetProviderForModel} onClose={() => { setShowModelForm(false); setTargetProviderForModel(null); }} onSaved={async () => { await load(); await loadDetail(selected, true, true); }} />
      <BatchModelsModal
        open={showBatchModal}
        provider={selected}
        models={selectedBatchModels}
        onClose={() => setShowBatchModal(false)}
        onSaved={(updated) => {
          setProviderModels(updated);
          if (selected) {
            const cached = detailCache.current.get(selected.id);
            if (cached) detailCache.current.set(selected.id, { ...cached, models: updated });
          }
        }}
      />
      <CredentialFormModal open={showCredForm} providerId={selected?.id ?? null} editing={editingCred} onClose={() => { setShowCredForm(false); setEditingCred(null); }} onSaved={async () => { await loadDetail(selected, true, true); await load(); }} />
      <ConfirmDialog
        open={confirmDialog.open}
        title={confirmDialog.title}
        message={confirmDialog.message}
        danger={confirmDialog.danger}
        onCancel={closeConfirm}
        onConfirm={confirmDialog.onConfirm}
      />
    </div>
  );
}
