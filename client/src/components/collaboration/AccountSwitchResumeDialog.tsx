/** plan-20261213-collab-v2：一键切换 Codex / Antigravity 账号并双模式续接协作任务弹窗。 */
import { useEffect, useState } from "react";
import { notify } from "../../store/toast";
import { Badge, Button, Dialog, Textarea, Tooltip } from "../ui";
import { AccountRefreshButton, AddAccountDialog, QuotaBuckets, quotaTone } from "./AccountQuotaPanel";
import { Avatar, icon } from "./Common";
import {
  names,
  type AccountProvider,
  type CollabAccount,
  type ResumePreview,
  type ResumeStrategy,
  type Room,
  type Round,
} from "./model";
import { botApi, useBot } from "./store";

type Props = {
  open: boolean;
  room: Room;
  agent: AccountProvider;
  roundId?: number;
  running?: boolean;
  defaultStrategy?: ResumeStrategy;
  onClose: () => void;
  onResumed?: (round: Round, updatedRoom: Room) => void;
};

export function AccountSwitchResumeDialog({
  open,
  room,
  agent,
  roundId,
  running = false,
  defaultStrategy = "new_session_summary",
  onClose,
  onResumed,
}: Props) {
  const accounts = useBot((s) => s.accounts);
  const accountsLoading = useBot((s) => s.accountsLoading);
  const refreshingIds = useBot((s) => s.refreshingAccountIds);
  const loadAccounts = useBot((s) => s.loadAccounts);
  const issue = useBot((s) => s.accountsIssue);

  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [strategy, setStrategy] = useState<ResumeStrategy>(defaultStrategy);
  const [preview, setPreview] = useState<ResumePreview | null>(null);
  const [promptText, setPromptText] = useState("");
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [switchingOnly, setSwitchingOnly] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [error, setError] = useState("");

  const providerAccounts = accounts.filter((a) => a.provider === agent);

  useEffect(() => {
    if (!open) {
      setSelectedId(null);
      return;
    }
    setError("");
    setStrategy(defaultStrategy);
    void loadAccounts(false);
    setLoadingPreview(true);
    void botApi
      .resumePreview(room.id, agent, roundId)
      .then((res) => {
        setPreview(res);
        setPromptText(defaultStrategy === "resume_original" ? res.resume_prompt : res.summary);
        if (defaultStrategy === "resume_original" && !res.has_original_context) {
          setStrategy("new_session_summary");
          setPromptText(res.summary);
        }
      })
      .catch((e) => setError(String(e)))
      .finally(() => setLoadingPreview(false));
  }, [open, room.id, agent, roundId, defaultStrategy, loadAccounts]);

  // 自动优先推荐非当前且剩余额度最高的账号
  useEffect(() => {
    if (!open || !providerAccounts.length) return;
    if (selectedId && providerAccounts.some((a) => a.id === selectedId)) return;
    const candidates = providerAccounts.filter((a) => !a.is_active);
    const pool = candidates.length ? candidates : providerAccounts;
    const best = [...pool].sort(
      (a, b) => (b.min_remaining_pct ?? -1) - (a.min_remaining_pct ?? -1),
    )[0];
    if (best) setSelectedId(best.id);
  }, [open, providerAccounts, selectedId]);

  function handleStrategyChange(next: ResumeStrategy) {
    setStrategy(next);
    if (preview) {
      setPromptText(next === "resume_original" ? preview.resume_prompt : preview.summary);
    }
  }

  async function handleDeleteAccount(acct: CollabAccount) {
    if (acct.is_active) return;
    setDeletingId(acct.id);
    setError("");
    try {
      await botApi.deleteAccount(acct.id);
      if (selectedId === acct.id) setSelectedId(null);
      notify.success(`已移除账号「${acct.label}」`);
      await loadAccounts(false);
    } catch (e) {
      setError(String(e));
    } finally {
      setDeletingId(null);
    }
  }

  async function handleSwitchOnly() {
    if (!selectedId) return;
    setSwitchingOnly(true);
    setError("");
    try {
      const acct = await botApi.activateAccount(selectedId);
      notify.success(`已切换 ${names[agent]} 账号为「${acct.label}」`);
      await loadAccounts(false);
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setSwitchingOnly(false);
    }
  }

  async function handleSwitchAndResume() {
    if (!selectedId || running) return;
    setSubmitting(true);
    setError("");
    try {
      const res = await botApi.switchResume(room.id, {
        agent,
        account_id: selectedId,
        strategy,
        prompt_override: promptText.trim(),
        round_id: roundId,
      });
      useBot.getState().patchLocalRoom(res.room);
      void loadAccounts(false);
      notify.success(
        `已切换为「${res.account.label}」并${
          strategy === "new_session_summary" ? "在新对话注入摘要续接" : "在原有会话继续执行"
        }`,
      );
      onResumed?.(res.round, res.room);
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setSubmitting(false);
    }
  }

  const canResumeOriginal = Boolean(preview?.has_original_context);

  return (
    <>
      <Dialog
        open={open}
        onClose={onClose}
        title={
          <span className="co-row">
            <Avatar agent={agent} size={20} />
            切换 {names[agent]} 账号并续接任务
          </span>
        }
        subtitle="选择额度充裕的账号，并按额度消耗偏好选择新对话摘要续接或原有会话继续"
        width={620}
        footer={
          <>
            <Button onClick={onClose}>取消</Button>
            <Button
              variant="outline"
              disabled={!selectedId || switchingOnly || submitting}
              loading={switchingOnly}
              onClick={() => void handleSwitchOnly()}
            >
              仅切换账号
            </Button>
            <Button
              variant="primary"
              disabled={!selectedId || running || submitting || loadingPreview}
              loading={submitting}
              icon={icon("arrowRight", 14)}
              onClick={() => void handleSwitchAndResume()}
            >
              {running ? "请先停止当前轮次" : "一键切换并续接"}
            </Button>
          </>
        }
      >
        <div className="co-resume-body">
          {/* 步骤 1：选择目标账号 */}
          <div className="co-resume-section">
            <div className="co-resume-sec-head">
              <strong>1. 选择目标账号</strong>
              <div className="co-acct-toolbar-ops">
                <Button
                  size="xs"
                  variant="ghost"
                  loading={accountsLoading}
                  icon={icon("reload", 12)}
                  onClick={() => void loadAccounts(true)}
                >
                  刷新额度
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  icon={icon("plus", 12)}
                  onClick={() => setAddOpen(true)}
                >
                  登录新账号
                </Button>
              </div>
            </div>

            <small>{issue ? <span role="alert">{issue}</span> : "额度为已保存的快照，并非实时数据。"}</small>
            {!providerAccounts.length ? (
              <div className="co-acct-empty">
                {accountsLoading ? "正在读取账号…" : "点击「刷新额度」同步本机账号，或选择「登录新账号」。"}
              </div>
            ) : (
              <div className="co-resume-accounts" role="radiogroup" aria-label="目标账号列表">
                {providerAccounts.map((acct: CollabAccount) => {
                  const chosen = selectedId === acct.id;
                  const tone = quotaTone(acct.min_remaining_pct);
                  const isRefreshing = refreshingIds.includes(acct.id);
                  return (
                    <div
                      key={acct.id}
                      role="radio"
                      tabIndex={0}
                      aria-checked={chosen}
                      className={"co-resume-acct-opt" + (chosen ? " is-selected" : "")}
                      onClick={() => setSelectedId(acct.id)}
                      onKeyDown={(e) => {
                        if (e.target !== e.currentTarget) return;
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setSelectedId(acct.id);
                        }
                      }}
                    >
                      <div className="co-acct-card-head">
                        <div className="co-acct-ident-row">
                          <strong>{acct.label}</strong>
                          {acct.is_active && <Badge size="xs" tone="neutral">当前</Badge>}
                          {acct.plan_type && <Badge size="xs" tone="info">{acct.plan_type}</Badge>}
                          {acct.status === "unauthorized" ? (
                            <Badge size="xs" tone="danger">登录已失效</Badge>
                          ) : (
                            acct.min_remaining_pct != null && (
                              <Badge
                                size="xs"
                                tone={tone === "danger" ? "danger" : tone === "warn" ? "warning" : "success"}
                              >
                                最低剩余 {acct.min_remaining_pct}%
                              </Badge>
                            )
                          )}
                        </div>
                        <div className="co-acct-ops">
                          <AccountRefreshButton
                            account={acct}
                            stopPropagation
                            disabled={switchingOnly || submitting || deletingId !== null}
                            onError={setError}
                          />
                          {!acct.is_active && (
                            <Tooltip content="移除该历史账号">
                              <Button
                                size="xs"
                                variant="ghost"
                                iconOnly
                                loading={deletingId === acct.id}
                                disabled={deletingId !== null || isRefreshing || switchingOnly || submitting}
                                icon={icon("delete", 13)}
                                aria-label={`移除账号 ${acct.label}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleDeleteAccount(acct);
                                }}
                              />
                            </Tooltip>
                          )}
                          {chosen && icon("checkCircle", 16)}
                        </div>
                      </div>
                      <QuotaBuckets buckets={acct.buckets} stale={acct.quota_stale} lastSuccessAt={acct.quota_last_success_at} />
                      {acct.error && <div className="co-acct-err">{acct.error}</div>}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* 步骤 2：选择续接方式 */}
          <div className="co-resume-section">
            <div className="co-resume-sec-head">
              <strong>2. 选择任务续接方式</strong>
            </div>
            <div className="co-strategy-grid" role="radiogroup" aria-label="任务续接方式">
              <button
                type="button"
                role="radio"
                aria-checked={strategy === "new_session_summary"}
                className={"co-strategy-card" + (strategy === "new_session_summary" ? " is-selected" : "")}
                onClick={() => handleStrategyChange("new_session_summary")}
              >
                <div className="co-strategy-title">
                  <span>新对话注入摘要续接</span>
                  <Badge size="xs" tone="success">推荐 · 省额度</Badge>
                </div>
                <span className="co-strategy-desc">
                  在 {names[agent]} 中开启全新干净对话，自动注入当前任务进度、已改文件与中断摘要；上下文精简，额度消耗更慢。
                </span>
              </button>

              <button
                type="button"
                role="radio"
                aria-checked={strategy === "resume_original"}
                disabled={!canResumeOriginal}
                className={"co-strategy-card" + (strategy === "resume_original" ? " is-selected" : "")}
                onClick={() => handleStrategyChange("resume_original")}
              >
                <div className="co-strategy-title">
                  <span>原有会话直接继续</span>
                  <Badge size="xs" tone={canResumeOriginal ? "warning" : "neutral"}>
                    {canResumeOriginal ? "消耗较快" : "无原会话"}
                  </Badge>
                </div>
                <span className="co-strategy-desc">
                  {canResumeOriginal
                    ? `沿用原会话 #${preview?.context_id.slice(0, 10)} 直接继续，保留全部历史上下文（部分账号切换后可能需回退新对话）。`
                    : "当前成员尚未建立可续接的原会话 ID，请使用新对话注入摘要续接。"}
                </span>
              </button>
            </div>
          </div>

          {/* 步骤 3：续接内容预览与微调 */}
          <div className="co-resume-section">
            <div className="co-resume-sec-head">
              <strong>
                {strategy === "new_session_summary" ? "3. 注入的新对话任务摘要（可编辑）" : "3. 续接指令（可编辑）"}
              </strong>
              {loadingPreview && <small>正在整理任务执行情况…</small>}
            </div>
            <Textarea
              rows={strategy === "new_session_summary" ? 6 : 3}
              aria-label="续接内容"
              value={promptText}
              onChange={(e) => setPromptText(e.target.value)}
              placeholder="系统会自动汇总本轮任务目标、已完成步骤与改动文件…"
            />
          </div>

          {error && (
            <div className="co-acct-err" role="alert">
              {error}
            </div>
          )}
        </div>
      </Dialog>

      <AddAccountDialog
        open={addOpen}
        defaultProvider={agent}
        onClose={() => setAddOpen(false)}
        onAdded={(acct) => {
          setSelectedId(acct.id);
          void loadAccounts(false);
        }}
      />
    </>
  );
}
