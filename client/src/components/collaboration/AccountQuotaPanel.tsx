/** plan-20261213-collab-v2：Codex 与 Antigravity 多账号管理、实时额度查看、隔离登录与一键切换。 */
import { useEffect, useRef, useState, type ComponentType } from "react";
import { ConfirmDialog } from "../ConfirmDialog";
import type { QuotaRowsProps } from "../../plugins/settings/QuotaSettings";
import { notify } from "../../store/toast";
import { Badge, Button, Collapse, Dialog, Input, Section, Segmented, Switch, Tooltip } from "../ui";
import { Avatar, icon } from "./Common";
import {
  names,
  type AccountLoginState,
  type AccountProvider,
  type CollabAccount,
  type QuotaBucket,
} from "./model";
import { botApi, useBot } from "./store";

const PROVIDERS: AccountProvider[] = ["codex", "antigravity"];

export function quotaTone(pct: number | null | undefined): "ok" | "warn" | "danger" {
  if (pct == null) return "ok";
  if (pct <= 5) return "danger";
  if (pct <= 20) return "warn";
  return "ok";
}

export function formatResetTime(iso: string, epoch?: number | null): string {
  const ms = epoch ? epoch * 1000 : iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(ms)) return "";
  const diff = ms - Date.now();
  if (diff <= 0) return "即将重置";
  const mins = Math.round(diff / 60_000);
  if (mins < 60) return `${mins} 分钟后重置`;
  const hours = Math.floor(mins / 60);
  const remMin = mins % 60;
  if (hours < 24) return remMin ? `${hours} 小时 ${remMin} 分后重置` : `${hours} 小时后重置`;
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi} 重置`;
}

export function QuotaBuckets({ buckets, stale = false, lastSuccessAt }: {
  buckets: QuotaBucket[];
  stale?: boolean;
  lastSuccessAt?: number | null;
}) {
  const [expanded, setExpanded] = useState(false);
  if (!buckets.length) return null;
  const modelBuckets = buckets.filter((bucket) => bucket.window === "model");
  const windowBuckets = buckets.filter((bucket) => bucket.window !== "model");
  const previewCount = modelBuckets.length > 6 ? (windowBuckets.length ? 0 : 4) : modelBuckets.length;
  const extraModels = modelBuckets.slice(previewCount);
  const renderBuckets = (rows: QuotaBucket[]) => rows.length > 0 && (
    <div className="co-acct-buckets">
      {rows.map((b) => {
        const tone = quotaTone(b.remaining_pct);
        const resetText = stale ? "" : formatResetTime(b.reset_at, b.reset_epoch);
        return (
          <div className="co-quota-row" key={b.id} data-tone={tone}>
            <div className="co-quota-head">
              <Tooltip content={b.label}>
                <span className="co-quota-label">{b.label}</span>
              </Tooltip>
              <span className="co-quota-pct">剩余 {b.remaining_pct}%</span>
            </div>
            <div className="co-quota-track" aria-hidden>
              <span className="co-quota-fill" style={{ width: `${Math.max(0, Math.min(100, b.remaining_pct))}%` }} />
            </div>
            {resetText && <span className="co-quota-reset">{resetText}</span>}
          </div>
        );
      })}
    </div>
  );
  return (
    <>
      {stale && <small className="co-quota-reset">上次成功额度（非实时）{lastSuccessAt ? ` · ${new Date(lastSuccessAt).toLocaleString()}` : ""}</small>}
      {renderBuckets([...windowBuckets, ...modelBuckets.slice(0, previewCount)])}
      {extraModels.length > 0 && (
        <>
          <Button size="xs" variant="subtle" aria-expanded={expanded} onClick={() => setExpanded((open) => !open)}>
            {expanded ? "收起逐模型额度" : `查看其余 ${extraModels.length} 项逐模型额度`}
          </Button>
          <Collapse open={expanded} lazy>{() => renderBuckets(extraModels)}</Collapse>
        </>
      )}
    </>
  );
}

/** 新增隔离登录账号弹窗（不中断当前正在使用的主账号）。 */
export function AddAccountDialog({
  open,
  defaultProvider = "codex",
  onClose,
  onAdded,
}: {
  open: boolean;
  defaultProvider?: AccountProvider;
  onClose: () => void;
  onAdded: (acct: CollabAccount) => void;
}) {
  const [provider, setProvider] = useState<AccountProvider>(defaultProvider);
  const [method, setMethod] = useState<"browser" | "no_browser" | "chatgpt" | "device" | "api_key">("chatgpt");
  const [label, setLabel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [activate, setActivate] = useState(false);
  const [starting, setStarting] = useState(false);
  const [submittingCode, setSubmittingCode] = useState(false);
  const [authCode, setAuthCode] = useState("");
  const [session, setSession] = useState<AccountLoginState | null>(null);
  const [error, setError] = useState("");
  const pollRef = useRef<number | null>(null);

  useEffect(() => {
    if (!open) return;
    setProvider(defaultProvider);
    setMethod(defaultProvider === "codex" ? "chatgpt" : "browser");
    setLabel("");
    setApiKey("");
    setActivate(false);
    setAuthCode("");
    setSession(null);
    setError("");
  }, [open, defaultProvider]);

  useEffect(() => {
    setMethod(provider === "codex" ? "chatgpt" : "browser");
    setActivate(false);
    setSession(null);
    setError("");
  }, [provider]);

  useEffect(() => {
    if (!open || !session || session.status !== "pending") return;
    const poll = () => {
      void botApi.accountLoginStatus(session.login_id).then((next) => {
        setSession(next);
        if (next.status === "completed" && next.account) {
          notify.success(`已添加 ${names[next.provider]} 账号：${next.account.label}`);
          onAdded(next.account);
          onClose();
        } else if (next.status === "failed") {
          setError(next.error || "登录失败，请重试");
        }
      }).catch(() => { /* 忽略短暂轮询抖动 */ });
    };
    pollRef.current = window.setInterval(poll, 1800);
    return () => {
      if (pollRef.current != null) window.clearInterval(pollRef.current);
      pollRef.current = null;
    };
  }, [open, session, onAdded, onClose]);

  async function handleClose() {
    if (session && session.status === "pending") {
      void botApi.cancelAccountLogin(session.login_id).catch(() => {});
    }
    onClose();
  }

  async function start() {
    setStarting(true);
    setError("");
    try {
      const res = await botApi.startAccountLogin({
        provider,
        method,
        api_key: method === "api_key" ? apiKey : "",
        label: label.trim(),
        activate,
      });
      setSession(res);
      if (res.status === "completed" && res.account) {
        notify.success(`已添加 ${names[provider]} 账号：${res.account.label}`);
        onAdded(res.account);
        onClose();
        return;
      }
      const targetUrl = res.auth_url || res.verification_url;
      if (targetUrl) {
        window.open(targetUrl, "_blank", "noopener,noreferrer");
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setStarting(false);
    }
  }

  async function submitCode() {
    if (!session || !authCode.trim()) return;
    setSubmittingCode(true);
    setError("");
    try {
      const next = await botApi.completeAccountLogin(session.login_id, authCode.trim());
      setSession(next);
      if (next.status === "completed" && next.account) {
        notify.success(`已添加 ${names[provider]} 账号：${next.account.label}`);
        onAdded(next.account);
        onClose();
      } else if (next.status === "failed") {
        setError(next.error || "授权码校验失败");
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setSubmittingCode(false);
    }
  }

  const openUrl = session?.auth_url || session?.verification_url || "";

  return (
    <Dialog
      open={open}
      onClose={() => void handleClose()}
      title="添加协作账号"
      subtitle="在独立隔离目录完成登录，不会影响当前正在使用的主账号"
      width={480}
      footer={
        <>
          <Button onClick={() => void handleClose()}>
            {session?.status === "pending" ? "取消登录" : "关闭"}
          </Button>
          {!session && (
            <Button
              variant="primary"
              loading={starting}
              disabled={starting || (method === "api_key" && !apiKey.trim())}
              onClick={() => void start()}
            >
              开始登录
            </Button>
          )}
          {session?.status === "pending" && session.needs_code && (
            <Button
              variant="primary"
              loading={submittingCode}
              disabled={submittingCode || !authCode.trim()}
              onClick={() => void submitCode()}
            >
              提交授权码
            </Button>
          )}
        </>
      }
    >
      <div className="co-login-form">
        {!session && (
          <>
            <div className="ui-field">
              <span className="ui-field-label">选择软件</span>
              <Segmented<AccountProvider>
                block
                aria-label="选择账号所属软件"
                value={provider}
                onChange={setProvider}
                options={[
                  { value: "codex", label: "Codex" },
                  { value: "antigravity", label: "Antigravity" },
                ]}
              />
            </div>

            <div className="ui-field">
              <span className="ui-field-label">登录方式</span>
              {provider === "codex" ? (
                <Segmented<"chatgpt" | "device" | "api_key">
                  block
                  aria-label="Codex 登录方式"
                  value={(method === "device" || method === "api_key" ? method : "chatgpt")}
                  onChange={setMethod}
                  options={[
                    { value: "chatgpt", label: "浏览器 OAuth" },
                    { value: "device", label: "设备码" },
                    { value: "api_key", label: "API Key" },
                  ]}
                />
              ) : (
                <Segmented<"browser" | "no_browser">
                  block
                  aria-label="Antigravity 登录方式"
                  value={method === "no_browser" ? "no_browser" : "browser"}
                  onChange={setMethod}
                  options={[
                    { value: "browser", label: "浏览器 OAuth" },
                    { value: "no_browser", label: "授权码粘贴" },
                  ]}
                />
              )}
            </div>

            {provider === "codex" && method === "api_key" && (
              <div className="ui-field">
                <span className="ui-field-label">OpenAI API Key</span>
                <Input
                  type="password"
                  placeholder="sk-..."
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                />
              </div>
            )}

            <div className="ui-field">
              <span className="ui-field-label">账号备注（可选）</span>
              <Input
                placeholder="例如：主号 / 备用号 / 团队 Plus 号（留空自动取邮箱）"
                value={label}
                maxLength={120}
                onChange={(e) => setLabel(e.target.value)}
              />
            </div>

            <div className="co-row co-between">
              <span className="ui-field-label">{provider === "antigravity" ? "添加后立即切换（默认保留当前账号）" : "登录完成后立即切换为当前使用账号"}</span>
              <Switch checked={activate} onChange={setActivate} />
            </div>
          </>
        )}

        {session && (
          <div className="co-login-box">
            <div className="co-row co-between">
              <span className="co-row">
                <Avatar agent={provider} size={20} />
                <strong>等待完成 {names[provider]} 授权…</strong>
              </span>
              <Badge size="xs" tone={session.status === "pending" ? "info" : session.status === "completed" ? "success" : "danger"}>
                {session.status === "pending" ? "进行中" : session.status === "completed" ? "已完成" : "失败"}
              </Badge>
            </div>

            {session.user_code && (
              <div className="co-login-code">
                <span>{session.user_code}</span>
                <Button
                  size="xs"
                  variant="outline"
                  icon={icon("copy", 13)}
                  onClick={() => {
                    void navigator.clipboard.writeText(session.user_code);
                    notify.success("已复制设备码");
                  }}
                >
                  复制设备码
                </Button>
              </div>
            )}

            {openUrl && (
              <div className="co-row co-between">
                <Button
                  size="sm"
                  variant="secondary"
                  icon={icon("export", 14)}
                  onClick={() => window.open(openUrl, "_blank", "noopener,noreferrer")}
                >
                  打开浏览器授权页面
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  icon={icon("copy", 13)}
                  onClick={() => {
                    void navigator.clipboard.writeText(openUrl);
                    notify.success("已复制授权链接");
                  }}
                >
                  复制链接
                </Button>
              </div>
            )}

            {openUrl && <div className="co-login-url">{openUrl}</div>}

            {session.needs_code && (
              <div className="ui-field">
                <span className="ui-field-label">粘贴授权码或回调链接</span>
                <Input
                  placeholder="完成 Google 登录后，粘贴页面显示的授权码或完整回调 URL"
                  value={authCode}
                  onChange={(e) => setAuthCode(e.target.value)}
                />
              </div>
            )}
          </div>
        )}

        {error && (
          <div className="co-acct-err" role="alert">
            {error}
          </div>
        )}
      </div>
    </Dialog>
  );
}

/** plan-20261214-account-single-refresh：账号卡片内复用的单账号额度刷新按钮。 */
export function AccountRefreshButton({
  account,
  disabled = false,
  stopPropagation = false,
  onError,
}: {
  account: CollabAccount;
  disabled?: boolean;
  stopPropagation?: boolean;
  onError?: (message: string) => void;
}) {
  const accountsLoading = useBot((s) => s.accountsLoading);
  const refreshingIds = useBot((s) => s.refreshingAccountIds);
  const refreshAccount = useBot((s) => s.refreshAccount);
  const isRefreshing = refreshingIds.includes(account.id);

  async function handleClick() {
    onError?.("");
    try {
      const updated = await refreshAccount(account.id);
      if (updated.error) {
        notify.error(updated.error);
      } else {
        notify.success(`已刷新「${updated.label}」额度`);
      }
    } catch (e) {
      const msg = String(e);
      if (onError) onError(msg);
      else notify.error(msg);
    }
  }

  return (
    <Tooltip content="刷新此账号额度">
      <Button
        size="xs"
        variant="ghost"
        iconOnly
        loading={isRefreshing}
        disabled={disabled || accountsLoading}
        icon={icon("reload", 13)}
        aria-label={`刷新 ${account.label} 额度`}
        onClick={(e) => {
          if (stopPropagation) e.stopPropagation();
          void handleClick();
        }}
      />
    </Tooltip>
  );
}

export function AccountQuotaPanel({
  layout: Layout,
  filterProvider,
  onSelectSwitch,
}: {
  layout?: ComponentType<QuotaRowsProps>;
  filterProvider?: AccountProvider;
  /** 可选：在会话内弹窗里提供「切换并续接任务」回调。 */
  onSelectSwitch?: (account: CollabAccount) => void;
}) {
  const accounts = useBot((s) => s.accounts);
  const loading = useBot((s) => s.accountsLoading);
  const issue = useBot((s) => s.accountsIssue);
  const refreshingIds = useBot((s) => s.refreshingAccountIds);
  const loadAccounts = useBot((s) => s.loadAccounts);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [renamingId, setRenamingId] = useState<number | null>(null);
  const [renameText, setRenameText] = useState("");
  const [addOpen, setAddOpen] = useState<AccountProvider | null>(null);

  useEffect(() => {
    void loadAccounts(false);
  }, [loadAccounts]);

  const providers = filterProvider ? [filterProvider] : PROVIDERS;
  const [deletion, askRemoval] = useState<CollabAccount | null>(null);
  const lock = useRef(false);

  useEffect(() => {
    if (deletion && (!accounts.includes(deletion) || deletion.is_active)) askRemoval(null);
    if (renamingId && !accounts.some(a => a.id === renamingId)) setRenamingId(null);
  }, [accounts, deletion, renamingId]);

  function begin(acct: CollabAccount) {
    const state = useBot.getState();
    if (lock.current || state.accountsLoading || state.refreshingAccountIds.includes(acct.id)) return false;
    if (!state.accounts.includes(acct)) {
      notify.error("账号信息有变，请核对后再操作。");
      return false;
    }
    lock.current = true;
    setBusyId(acct.id);
    return true;
  }

  function finish() {
    lock.current = false;
    setBusyId(null);
  }

  function refresh() {
    if (!lock.current && !useBot.getState().accountsLoading) void loadAccounts(true);
  }

  async function activate(acct: CollabAccount) {
    if (acct.is_active || !begin(acct)) return;
    try {
      const updated = await botApi.activateAccount(acct.id);
      if (updated?.id !== acct.id || !updated.is_active) throw new Error("未确认切换结果，请刷新后核对。");
      notify.success(`已切换 ${names[acct.provider]} 当前账号为「${acct.label}」`);
      await loadAccounts(false);
    } catch (e) {
      notify.error(String(e));
    } finally {
      finish();
    }
  }

  async function saveRename(acct: CollabAccount) {
    const clean = renameText.trim();
    if (!clean) {
      setRenamingId(null);
      return;
    }
    if (renamingId !== acct.id || !begin(acct)) return;
    try {
      const updated = await botApi.renameAccount(acct.id, clean);
      if (updated?.id !== acct.id || updated.label !== clean) throw new Error("未确认备注，请刷新后核对。");
      setRenamingId(null);
      await loadAccounts(false);
    } catch (e) {
      notify.error(String(e));
    } finally {
      finish();
    }
  }

  async function remove(acct: CollabAccount) {
    if (acct.is_active || acct !== deletion || !begin(acct)) return;
    try {
      if (await botApi.deleteAccount(acct.id) !== true) throw new Error("未确认移除结果，请刷新后核对。");
      askRemoval(null);
      notify.success(`已移除账号「${acct.label}」`);
      await loadAccounts(false);
    } catch (e) {
      notify.error(String(e));
    } finally {
      finish();
    }
  }

  return (
    <div className="co-acct-wrap">
      <div className="co-acct-toolbar">
        <small>{issue ? <span role="alert">{issue}</span> :
          "额度为已保存的快照，并非实时数据。点击「刷新额度」同步本机账号。"}</small>
        <div className="co-acct-toolbar-ops">
          <Button
            size="sm"
            variant="secondary"
            loading={loading}
            disabled={loading || busyId !== null}
            icon={icon("reload", 14)}
            onClick={refresh}
          >
            刷新额度
          </Button>
          <Button
            size="sm"
            variant="primary"
            icon={icon("plus", 14)}
            onClick={() => setAddOpen(filterProvider ?? "codex")}
          >
            登录新账号
          </Button>
        </div>
      </div>

      {providers.map((provider) => {
        const list = accounts.filter((a) => a.provider === provider);
        return (
          <Section
            key={provider}
            flush
            title={
              <span className="co-pref-provider">
                <Avatar agent={provider} size={20} />
                {names[provider]} 账号与额度
              </span>
            }
            desc={list.length ? `已保存 ${list.length} 个账号` : `暂无已保存的 ${names[provider]} 账号`}
            actions={
              <Button
                size="xs"
                variant="outline"
                icon={icon("plus", 12)}
                onClick={() => setAddOpen(provider)}
              >
                添加 {names[provider]} 账号
              </Button>
            }
          >
            {!list.length ? (
              <div className="co-acct-empty">
                {loading ? "正在读取账号…" : "点击「刷新额度」同步本机账号，或选择「添加账号」。"}
              </div>
            ) : Layout && !onSelectSwitch ? (
              <Layout
                items={list} providerName={names[provider]} loading={loading} refreshing={refreshingIds}
                busyId={busyId} editing={renamingId} draft={renameText} edit={setRenameText}
                rename={(a) => { setRenamingId(a.id); setRenameText(a.label); }}
                cancel={() => setRenamingId(null)}
                activate={activate} save={saveRename} remove={askRemoval}
              />
            ) : (
              <div className="co-acct-list">
                {list.map((acct) => {
                  const tone = quotaTone(acct.min_remaining_pct);
                  const isRenaming = renamingId === acct.id;
                  const isRefreshing = refreshingIds.includes(acct.id);
                  return (
                    <div key={acct.id} className={"co-acct-card" + (acct.is_active ? " is-active" : "")}>
                      <div className="co-acct-card-head">
                        {isRenaming ? (
                          <div className="co-acct-rename">
                            <Input
                              size="sm"
                              autoFocus
                              maxLength={120}
                              value={renameText}
                              onChange={(e) => setRenameText(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.nativeEvent.isComposing) return;
                                if (e.key === "Enter") void saveRename(acct);
                                if (e.key === "Escape") setRenamingId(null);
                              }}
                            />
                            <Button size="xs" variant="primary" onClick={() => void saveRename(acct)}>保存</Button>
                            <Button size="xs" variant="ghost" onClick={() => setRenamingId(null)}>取消</Button>
                          </div>
                        ) : (
                          <div className="co-acct-ident">
                            <div className="co-acct-ident-text">
                              <div className="co-acct-ident-row">
                                <strong>{acct.label}</strong>
                                {acct.is_active && <Badge size="xs" tone="success">当前使用</Badge>}
                                {acct.plan_type && <Badge size="xs" tone="neutral">{acct.plan_type}</Badge>}
                                {acct.status === "exhausted" && <Badge size="xs" tone="danger">额度已耗尽</Badge>}
                                {acct.status === "low" && <Badge size="xs" tone="warning">额度偏低</Badge>}
                                {acct.status === "unauthorized" && <Badge size="xs" tone="danger">登录失效</Badge>}
                              </div>
                              {acct.email && acct.email !== acct.label && <small>{acct.email}</small>}
                            </div>
                          </div>
                        )}

                        <div className="co-acct-ops">
                          {onSelectSwitch && (
                            <Button
                              size="xs"
                              variant={tone === "danger" ? "outline" : "primary"}
                              onClick={() => onSelectSwitch(acct)}
                            >
                              切换并续接
                            </Button>
                          )}
                          {!acct.is_active && !onSelectSwitch && (
                            <Button
                              size="xs"
                              variant="secondary"
                              loading={busyId === acct.id}
                              disabled={busyId !== null || isRefreshing}
                              onClick={() => void activate(acct)}
                            >
                              切换使用
                            </Button>
                          )}
                          <AccountRefreshButton account={acct} disabled={busyId !== null} />
                          <Tooltip content="重命名备注">
                            <Button
                              size="xs"
                              variant="ghost"
                              iconOnly
                              disabled={busyId !== null || isRefreshing}
                              icon={icon("edit", 13)}
                              aria-label="重命名备注"
                              onClick={() => {
                                setRenamingId(acct.id);
                                setRenameText(acct.label);
                              }}
                            />
                          </Tooltip>
                          {!acct.is_active && (
                            <Tooltip content="移除已保存账号">
                              <Button
                                size="xs"
                                variant="danger-ghost"
                                iconOnly
                                disabled={busyId !== null || isRefreshing}
                                icon={icon("delete", 13)}
                                aria-label="移除账号"
                                onClick={() => askRemoval(acct)}
                              />
                            </Tooltip>
                          )}
                        </div>
                      </div>

                      <QuotaBuckets buckets={acct.buckets} stale={acct.quota_stale} lastSuccessAt={acct.quota_last_success_at} />
                      {acct.error && <div className="co-acct-err">{acct.error}</div>}
                    </div>
                  );
                })}
              </div>
            )}
          </Section>
        );
      })}

      {deletion && (
        <ConfirmDialog open title="移除已保存账号"
          message={"确认移除「" + deletion.label + "」？本机保存的独立登录资料也会被删除，之后需要重新登录。"}
          confirmLabel="确认移除" danger busy={busyId !== null || loading}
          onCancel={() => askRemoval(null)} onConfirm={() => void remove(deletion)} />
      )}
      <AddAccountDialog
        open={addOpen !== null}
        defaultProvider={addOpen ?? "codex"}
        onClose={() => setAddOpen(null)}
        onAdded={() => void loadAccounts(false)}
      />
    </div>
  );
}
