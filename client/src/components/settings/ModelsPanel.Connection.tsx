/** 连接、账号与代理只在第一方宿主呈现。两条入口复用同一受控视图；不向插件传递连接记录。 */
import { api } from "../../api/client";
import { IconRefresh, IconPlus, IconX, IconEye, IconEyeOff, IconCopy, IconCheck, IconInfo } from "../icons";
import { Button, Collapse, IconButton, Input, Segmented, Select, Tooltip } from "../ui";
import { Sw } from "./shared";
import { Ta3QuotaSection } from "./Ta3QuotaSection";
import { Ta3ConnectionFields } from "./Ta3ConnectionFields";
import { KiroQuotaSection } from "./KiroQuotaSection";
import { AntigravityQuotaSection } from "./AntigravityQuotaSection";
import { OAUTH_FORMATS } from "../chat/modelGroups";
import type { useModelsPanelOperations } from "./ModelsPanel.Operations";
import {
  PROXY_MODES, STRATEGY_OPTS, apiFormatOptions, credDesc, credStatusClass,
  credStatusLabel, credentialsSectionTitle, formatCredits, notify,
} from "./ModelsPanel.shared";

export function ProviderConnection({ operations }: { operations: ReturnType<typeof useModelsPanelOperations> }) {
  const {
    patchProvider, handleResetCredential, loadCredits, handleCheckin,
    handleProxyTest, handleLogin, handleSync, handleLogout, handleAntigravityImport, handleAntigravityOAuth,
    handleAntigravityCancel,
  } = operations;
  const {
    credentials, setCredentials, credentialsError, busy, setShowCredForm, setEditingCred,
    authStatus, setAuthStatus, loginSequence, syncBusy, proxyTest, setConfirmDialog,
    showKey, setShowKey, revealedKey, setRevealedKey, copyingKey, setCopyingKey, showAllCreds, setShowAllCreds,
    closeConfirm, load, selected, isOAuth, activeCredentials, totalCredits, primaryCred, antigravityInfo, loadDetail,
  } = operations.fromProvider;
  if (!selected) return null;
  return (
    <>
      {/* plan-91-393：连接信息（Base URL / API 格式 / Key）归入同一分组卡片，与账号、额度、模型列表同级 */}
      {/* plan-114-450：连接区改为「左标签 / 右控件」行（参照 Qoder 设置行），三项对齐在同一条竖线上 */}
      <div className="models-section models-sec-conn">
        <div className="models-section-title">连接</div>
      {selected.api_format === "ta3" ? <Ta3ConnectionFields key={selected.id} provider={selected} onSaved={load} /> : <div className="models-field is-row">
        <label>Base URL</label>
        {/* key=provider.id：defaultValue 不随 props 更新，切换供应商时必须重挂载，
            否则残留上一个供应商的 URL（OAuth 类禁用态下尤其误导） */}
        <Input
          key={`base-${selected.id}`}
          defaultValue={selected.base_url || ""}
          // kiro / antigravity 的 base_url 是端点覆盖（可编辑），其余账号型供应商走内置地址且禁用
          disabled={OAUTH_FORMATS.has(selected.api_format) && selected.api_format !== "kiro" && selected.api_format !== "antigravity"}
          onBlur={(e) => { if (e.target.value.trim() !== (selected.base_url || "")) patchProvider(selected.id, { base_url: e.target.value.trim() }); }}
          aria-label="Base URL"
        />
      </div>}
      <div className="models-field is-row">
        <label>API 格式</label>
        <Select
          value={selected.api_format}
          onChange={(v) => patchProvider(selected.id, { api_format: v })}
          options={apiFormatOptions(selected.api_format)}
          aria-label="API 格式"
        />
      </div>

      {/* Key（plan-41-225 右列照图）：主区一个密码框 —— 填 Key 是绝大多数用户的唯一动作；
          多 Key/账号轮转是既有能力，收进下方「管理多个…」入口，保持界面专注。 */}
      {!isOAuth && (
        <div className="models-field is-row">
          <label>API Key</label>
          <div className="models-field-ctl">
            <Input
              key={`key-${selected.id}-${primaryCred?.id ?? "new"}-${showKey ? "revealed" : "masked"}`}
              type={showKey ? "text" : "password"}
              defaultValue={showKey ? (revealedKey || primaryCred?.api_key_preview || "") : (primaryCred?.api_key_preview || "")}
              placeholder="sk-..."
              wrapClassName="models-key-wrap"
              // plan-537-2245：聚焦即全选，任何输入都会整体替换，不会产生"掩码 + 新字符"的混合值。
              onFocus={(e) => e.currentTarget.select()}
              suffix={
                <div style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
                  {primaryCred?.has_api_key && (
                    <IconButton
                      size="sm"
                      title={copyingKey ? "已复制密钥" : "复制密钥"}
                      icon={copyingKey ? <IconCheck size={14} /> : <IconCopy size={14} />}
                      onClick={async () => {
                        try {
                          let k = revealedKey;
                          if (!k && primaryCred) {
                            const res = await api.revealProviderCredentialKey(primaryCred.id);
                            k = res.api_key;
                            setRevealedKey(k);
                          }
                          if (k) {
                            await navigator.clipboard.writeText(k);
                            setCopyingKey(true);
                            setTimeout(() => setCopyingKey(false), 1800);
                          }
                        } catch (err) {
                          notify(String(err));
                        }
                      }}
                    />
                  )}
                  <IconButton
                    size="sm"
                    title={showKey ? "隐藏密钥" : "显示明文密钥"}
                    icon={showKey ? <IconEyeOff size={14} /> : <IconEye size={14} />}
                    onClick={async () => {
                      if (showKey) {
                        setShowKey(false);
                        return;
                      }
                      try {
                        if (primaryCred?.has_api_key && !revealedKey) {
                          const res = await api.revealProviderCredentialKey(primaryCred.id);
                          setRevealedKey(res.api_key);
                        }
                        setShowKey(true);
                      } catch (err) {
                        notify(String(err));
                      }
                    }}
                  />
                </div>
              }
              onBlur={async (e) => {
                const v = e.target.value.trim();
                // 未改动（含仍是后端返回的掩码或与已加载的明文相同）→ 不写库
                if (!v || v === (primaryCred?.api_key_preview || "") || (revealedKey && v === revealedKey)) return;
                // plan-537-2245：含连续两个以上占位符一律不提交；真实 Key 不会出现 • 或 ?。
                if (/[•?]{2,}/.test(v)) return;
                try {
                  if (primaryCred) await api.updateProviderCredential(primaryCred.id, { api_key: v });
                  else await api.createProviderCredential(selected.id, { label: "默认凭据", api_key: v, priority: 0, is_active: true } as never);
                  setRevealedKey(v);
                  await loadDetail(selected, true, true);
                  await load();
                } catch (err) { notify(String(err)); }
              }}
              aria-label={`${selected.name} key`}
            />
          <button className="models-cred-toggle" onClick={() => setShowAllCreds((v) => !v)}>
            {showAllCreds ? "收起多 Key 管理" : credentials.length > 1 ? `管理多个 Key（${credentials.length}）` : "添加更多 Key 轮换使用"}
          </button>
          </div>
        </div>
      )}

      </div>

      {/* 账号登录型供应商：登录 / 同步 / 退出 */}
      {isOAuth && (
        <div className="models-section">
          <div className="models-section-title">
            <span className="ag-quota-title-inline">
              账号
              {selected.api_format === "antigravity" && (
                <Tooltip
                  content={
                    selected.auth_status === "logged_in"
                      ? "已通过 Google 账号连接。「导入本机登录态」复用已登录的 Antigravity 客户端；「应用内登录」走浏览器 Google 授权，适合没装客户端的机器；也可以在下方凭据里新增 API Key，走 Gemini 兼容接口。"
                      : "「导入本机登录态」复用已登录的 Antigravity 客户端（推荐）；「应用内登录」走浏览器 Google 授权，适合没装客户端的机器；也可以在下方凭据里新增 API Key，走 Gemini 兼容接口。"
                  }
                >
                  <span className="ag-quota-info-ic" tabIndex={0} aria-label="查看 Antigravity 账号连接说明">
                    <IconInfo size={13} />
                  </span>
                </Tooltip>
              )}
            </span>
          </div>
          {/* plan-91-393：账号区改为「头像 + 名称 + 状态角标」卡片，操作按钮靠右成组，不再与标签挤在一行 */}
          <div className="acct-card">
            <span className="acct-avatar" aria-hidden>{(selected.account_label || selected.name || "?").slice(0, 1).toUpperCase()}</span>
            <span className="acct-meta">
              <span className="acct-name">{selected.auth_status === "logged_in" ? (selected.account_label || "已登录账号") : "尚未登录"}</span>
              <span className={"acct-state" + (selected.auth_status === "logged_in" ? " is-on" : "")}>{selected.auth_status === "logged_in" ? "已连接" : "未登录"}</span>
            </span>
            <span className="acct-actions">
            {/* antigravity 有两条登录路径：导入本机客户端登录态（主）与应用内 OAuth（兜底） */}
            {selected.api_format === "antigravity" ? (
              <>
                <Button variant="secondary" size="sm" onClick={() => handleAntigravityImport(selected)} disabled={authStatus[selected.id]?.phase === "pending"}>
                  {authStatus[selected.id]?.phase === "pending" ? "登录中…" : "导入本机登录态"}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => handleAntigravityOAuth(selected)} disabled={authStatus[selected.id]?.phase === "pending"}>
                  应用内登录
                </Button>
                {authStatus[selected.id]?.phase === "pending" && (
                  <Button variant="ghost" size="sm" onClick={() => handleAntigravityCancel(selected)}>取消登录</Button>
                )}
              </>
            ) : (
              <>
            {/* plan-271-1364：workbuddy 支持多账号——按钮语义为「登录新账号」，
                成功后自动新增一条账号凭据；ta3/trae 保持原单账号文案与行为 */}
            <Button variant="secondary" size="sm" onClick={() => handleLogin(selected)} disabled={authStatus[selected.id]?.phase === "pending"}>
              {authStatus[selected.id]?.phase === "pending" ? "登录中…"
                : selected.api_format === "workbuddy" ? "登录新账号"
                  : selected.api_format === "ta3" ? "网页登录"
                    : selected.auth_status === "logged_in" ? "重新登录" : "登录账号"}
            </Button>
            {selected.api_format === "ta3" && authStatus[selected.id]?.phase === "pending" && (
              <Button variant="ghost" size="sm" onClick={async () => {
                loginSequence.current[selected.id] = (loginSequence.current[selected.id] || 0) + 1;
                try { await api.ta3LoginCancel(selected.id); } catch (error) { notify(String(error)); }
                setAuthStatus(s => ({ ...s, [selected.id]: { phase: "idle" } }));
              }}>取消登录</Button>
            )}
              </>
            )}
            {selected.auth_status === "logged_in" && (
              <>
                <Button variant="secondary" size="sm" onClick={() => handleSync(selected)} disabled={syncBusy === selected.id}>{syncBusy === selected.id ? "同步中…" : "同步模型"}</Button>
                {/* 多账号：workbuddy 的「退出」逐账号在凭据行内操作，此处保留整体退出 */}
                <Button variant="ghost" size="sm" onClick={() => handleLogout(selected)}>{selected.api_format === "workbuddy" ? "退出全部" : "退出"}</Button>
              </>
            )}
            </span>
          </div>
          {selected.api_format === "antigravity" && (
            <>
              {/* 档位 / project 常显（后端 ProviderOut 新增字段，两者都为空时整行不渲染） */}
              {antigravityInfo && (
                <div className="models-hint" role="status" style={{ padding: 0, marginTop: 6 }}>{antigravityInfo}</div>
              )}
              {authStatus[selected.id]?.phase === "pending" && (
                <div className="models-hint" role="status" style={{ padding: 0, marginTop: 6, lineHeight: 1.6 }}>
                  已打开浏览器授权页，请完成 Google 账号授权（最长等待 2 分钟）。
                </div>
              )}
            </>
          )}
          {selected.api_format === "ta3" && <div className="models-hint" role="status" style={{ padding: 0, lineHeight: 1.6, minHeight: "1.6em" }}>
            {authStatus[selected.id]?.phase === "pending" ? "等待浏览器授权，请在系统浏览器完成登录。"
              : selected.auth_status === "login_required" ? "TA3 登录方式已升级，请重新网页登录。"
                : selected.auth_status === "logged_in" ? "已通过网页登录连接。" : "点击「网页登录」，在系统浏览器授权后自动同步模型。"}
          </div>}
          <Collapse open={authStatus[selected.id]?.phase === "failed"}>
            <div className="models-err" style={{ marginTop: 6 }}>{authStatus[selected.id]?.error}</div>
          </Collapse>
          {selected.api_format === "workbuddy" && (
            <div className="models-hint" style={{ padding: 0, marginTop: 6 }}>
              点「登录新账号」可累积多个账号，旧账号会保留并参与轮转；每个账号单独显示积分与签到。
            </div>
          )}
        </div>
      )}

      {/* ta3 额度与用量（plan-270-1358：对齐 Ta+3 v0.4.6 额度查看） */}
      {selected.api_format === "ta3" && <Ta3QuotaSection key={selected.id} provider={selected} />}

      {/* kiro 剩余积分（plan-116-456：与 Kiro IDE 积分计同源） */}
      {selected.api_format === "kiro" && <KiroQuotaSection provider={selected} />}

      {/* antigravity 配额（周限额 + 5 小时限额）：已登录或已有 OAuth 账号凭据时才查询 */}
      {selected.api_format === "antigravity"
        && (selected.auth_status === "logged_in"
          || credentials.some((c) => (c.extra as Record<string, unknown> | null)?.kind === "antigravity_account")) && (
        <AntigravityQuotaSection
          key={selected.id}
          providerId={selected.id}
          credentials={credentials}
        />
      )}

      {/* 凭据管理（多 Key / 多账号）：账号登录类常驻；其余类型由上方入口展开。
          plan-114-449：用 Collapse 做高度过渡，点「管理多个 Key」不再整块跳出 */}
      <Collapse open={isOAuth || showAllCreds}>
      <div className="models-section">
        <div className="models-section-title">
          {credentialsSectionTitle(selected.api_format)}
          {selected.api_format !== "workbuddy" && (
            <Button variant="ghost" size="xs" icon={<IconPlus size={12} />} onClick={() => { setEditingCred(null); setShowCredForm(true); }}>添加 Key</Button>
          )}
        </div>
        {/* plan-565-2323 G2：刷新失败常驻提示——有旧数据时也要能看出「这不是最新状态」 */}
        {credentialsError && credentials.length > 0 && (
          <div className="models-inline-row" style={{ marginBottom: 8 }}>
            <span className="models-hint" style={{ padding: 0, color: "var(--warning)" }}>账号列表刷新失败，下面是上次的数据</span>
            <Button variant="ghost" size="xs" onClick={() => void loadDetail(selected, true, true)}>重试</Button>
          </div>
        )}
        {/* plan-271-1364 M3.2: 取用策略切换（多凭据时才显示）
            plan-565-2323 G2：按**可用**账号数判定——列表里已包含停用行，
            「有两条但都停用」时显示取用策略毫无意义。 */}
        <Collapse open={activeCredentials.length > 1}>
          <div className="models-inline-row" style={{ marginBottom: 8 }}>
            <span className="models-hint" style={{ padding: 0 }}>取用策略</span>
            <Segmented
              size="sm"
              value={selected.credential_strategy || "sticky"}
              onChange={(v) => patchProvider(selected.id, { credential_strategy: v })}
              aria-label="凭据取用策略"
              options={STRATEGY_OPTS.map((o) => ({ value: o.value, label: o.label }))}
            />
            <span className="models-hint" style={{ padding: 0 }}>{STRATEGY_OPTS.find((o) => o.value === (selected.credential_strategy || "sticky"))?.desc}</span>
          </div>
        </Collapse>
        <div className="models-cred-list">
          {credentials.map((c) => (
            <div key={c.id} className="models-cred-item">
              <div className="models-cred-main">
                <div className="models-cred-title">
                  {c.label || (selected.api_format === "workbuddy" ? `账号 #${c.id}` : `凭据 #${c.id}`)}
                  {/* plan-20261020-retry-cred-perf：标出当前会优先取用的那一条 */}
                  {c.preferred && c.is_active && (
                    <span className="models-badge sm ok">当前使用</span>
                  )}
                  <span className={"models-badge sm " + credStatusClass(c.status, c.is_active, c.demoted)}>
                    {credStatusLabel(c.status, c.is_active, c.demoted)}
                  </span>
                </div>
                <div className="models-cred-desc">
                  {credDesc(c, selected.api_format)}
                  {selected.api_format === "workbuddy" && c.credits != null && (
                    <span className="models-credits">积分 {formatCredits(c.credits)}</span>
                  )}
                  {c.last_error && <span className="models-err">{c.last_error}</span>}
                </div>
              </div>
              <div className="models-cred-actions">
                {/* plan-565-2323 G3：暂缓/冷却中的账号可一键复位（清冷却与错误） */}
                {(c.demoted || c.status === "cooldown") && c.is_active !== false && (
                  <Tooltip content="清除冷却与错误，恢复为可用">
                    <Button variant="ghost" size="xs" onClick={() => void handleResetCredential(c)}>复位</Button>
                  </Tooltip>
                )}
                {selected.api_format === "workbuddy" && (
                  <>
                    <IconButton size="xs" title="刷新积分余额" aria-label="刷新积分余额" icon={<IconRefresh size={12} />} onClick={() => loadCredits(selected, true)} />
                    {/* plan-565-2323 G2：停用账号不参与签到（它不在取用池里，签到只会白耗一次请求） */}
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() => handleCheckin(selected, c.id)}
                      disabled={busy || c.is_active === false}
                    >签到</Button>
                  </>
                )}
                <Sw checked={c.is_active} onChange={async (v) => {
                  // plan-565-2323 G2 + plan-20261123-ux-fixes：乐观切换并支持失败回滚，避免等待往返时开关迟滞或回弹
                  const prevActive = c.is_active;
                  setCredentials((prev) => prev.map((row) => (row.id === c.id ? { ...row, is_active: v } : row)));
                  try {
                    await api.updateProviderCredential(c.id, { is_active: v });
                    await loadDetail(selected, true, true);
                    await load();
                  } catch (e) {
                    setCredentials((prev) => prev.map((row) => (row.id === c.id ? { ...row, is_active: prevActive } : row)));
                    notify(String(e));
                  }
                }} />
                {!OAUTH_FORMATS.has(selected.api_format) && (
                  <Button variant="ghost" size="xs" onClick={() => { setEditingCred(c); setShowCredForm(true); }}>编辑</Button>
                )}
                {selected.api_format === "workbuddy" ? (
                  // 账号行：退出该账号（清其 auth 行并移除该凭据，其他账号不受影响）
                  <Button variant="ghost" size="xs" onClick={() => handleLogout(selected, c)}>退出该账号</Button>
                ) : (
                  <IconButton
                    size="xs"
                    tone="danger"
                    title="删除凭据"
                    aria-label="删除凭据"
                    icon={<IconX size={12} />}
                    onClick={() => setConfirmDialog({
                      open: true,
                      title: "删除凭据",
                      message: `删除凭据「${c.label || c.id}」？`,
                      danger: true,
                      onConfirm: async () => {
                        closeConfirm();
                        try { await api.deleteProviderCredential(c.id); await loadDetail(selected, true, true); } catch (e) { notify(String(e)); }
                      },
                    })}
                  />
                )}
              </div>
            </div>
          ))}
          {credentials.length === 0 && (
            credentialsError ? (
              // plan-565-2323 G2：加载失败不能显示成「暂无账号」——那会把一次请求失败
              // 变成「账号没了」的错觉，用户只会去重新登录。此处只给失败与重试。
              <div className="navpage-empty">
                账号列表加载失败，点击刷新重试
                <div style={{ marginTop: 8 }}>
                  <Button variant="ghost" size="xs" icon={<IconRefresh size={12} />} onClick={() => void loadDetail(selected, true, true)}>
                    刷新
                  </Button>
                </div>
              </div>
            ) : (
              <div className="navpage-empty">
                {selected.api_format === "workbuddy"
                  ? "暂无账号，点上方「登录新账号」添加（支持多账号轮转）"
                  : "暂无凭据，点击「添加 Key」新增（或使用账号登录）"}
              </div>
            )
          )}
        </div>
        {selected.api_format === "workbuddy" && (
          <div className="models-inline-row" style={{ marginTop: 8 }}>
            <Button
              variant="primary"
              size="xs"
              disabled={busy || (credentials.length > 0 && activeCredentials.length === 0)}
              onClick={() => handleCheckin(selected)}
            >
              {busy ? "签到中…" : "Buddy 加油站 · 签到领取积分"}
            </Button>
            {/* 积分余额（多账号合计；停用账号不计入）+ 实时刷新 */}
            <Tooltip content="workbuddy 积分余额（不含停用账号）">
              <span className="models-credits-head">
                积分 {totalCredits != null ? formatCredits(totalCredits) : "--"}
                <IconButton size="xs" title="刷新积分余额" aria-label="刷新积分余额" icon={<IconRefresh size={12} />} onClick={() => loadCredits(selected, true)} />
              </span>
            </Tooltip>
            <span className="models-hint" style={{ padding: 0 }}>
              {credentials.length > 0 && activeCredentials.length === 0
                ? "账号全部停用，启用后才会签到与计入积分"
                : "打开软件后会自动后台签到，此处可手动补签。"}
            </span>
          </div>
        )}
      </div>
      </Collapse>

      {/* 代理配置 */}
      <div className="models-section">
        <div className="models-section-title">代理</div>
        {/* plan-114-450：代理模式用统一分段控件（去掉原生 title，说明写在下方常驻一行） */}
        <Segmented
          value={selected.proxy_mode || "inherit"}
          onChange={(v) => patchProvider(selected.id, { proxy_mode: v })}
          aria-label="代理模式"
          options={PROXY_MODES.map((m) => ({ value: m.value, label: m.label }))}
        />
        <div className="models-hint" style={{ padding: 0 }}>{PROXY_MODES.find((m) => m.value === (selected.proxy_mode || "inherit"))?.desc}</div>
        <Collapse open={selected.proxy_mode === "custom"}>
          <div className="models-field" style={{ marginTop: 8 }}>
            <label>代理地址</label>
            <Input
              key={`proxy-${selected.id}`}
              placeholder="http://127.0.0.1:7897"
              defaultValue={selected.proxy_url || ""}
              onBlur={(e) => patchProvider(selected.id, { proxy_url: e.target.value.trim() || null })}
              aria-label="代理地址"
            />
          </div>
        </Collapse>
        <div className="models-inline-row" style={{ marginTop: 8 }}>
          <Button variant="ghost" size="xs" onClick={() => handleProxyTest(selected)}>测试该配置</Button>
          {/* 结果槽位常驻（空时只占一行高度），出现结果时不推动下方内容 */}
          <span className="models-hint models-test-slot" style={{ padding: 0 }} aria-live="polite">{proxyTest || ""}</span>
        </div>
      </div>
    </>
  );
}
