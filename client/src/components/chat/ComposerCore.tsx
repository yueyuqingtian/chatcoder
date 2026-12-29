import { useContext } from "react";
import { ConvoScopeContext } from "./convoScope";
import { ChipPort, vueChips } from "../../plugins/ChipPort";
import { PromptPort } from "../../plugins/PromptPort";
import { AttachmentFailures, ComposerAttachments } from "./ComposerAttachments";
import {
    IconPaperclip, IconMessageSquare, IconX, IconTarget, IconCheck, IconImage, IconCode, IconTerminal, IconBox,
    IconPlug, IconFileText, IconFolder, IconPuzzle, IconSparkles, IconLayoutGrid,
  } from "../icons";
import { IconPlusX, IconSendStop } from "../iconkit/MorphIcons";
import { PlusMenu } from "../composer/PlusMenu";
import { ModelEffortPicker } from "../composer/ModelEffortPicker";
import { ApprovalPicker } from "../composer/ApprovalPicker";
import { WorkspaceChip } from "../composer/WorkspaceChip";
import { QueueTray } from "../composer/QueueTray";
import { resolveEnterDelivery, resolveSendButtonState } from "../composer/queueDelivery";
import { customModeIcon } from "../composer/modeMeta";
import { Modal } from "../Modal";
import { ApprovalCard } from "./ApprovalCard";
import { useChatStore } from "../../store/chat";
import { CommandMenu } from "../composer/CommandMenu";
import { MentionMenu } from "../composer/MentionMenu";
import { resolveFileUrl } from "../../api/client";
import { openGallery } from "../../store/gallery";
import { Button, IconButton, Tooltip, Collapse } from "../ui";
import { TaskStarters } from "../home/TaskStarters";
import { BROWSER_REF_LABEL, type ComposerCoreProps } from "./ComposerCore.shared";
import { useComposerCoreSubmission } from "./ComposerCore.Submission";
import { QuestionWizardBox } from "./ComposerCore.questions";
import { UsageRing } from "./ComposerCore.auxiliary";

export function ComposerCore(viewProps: ComposerCoreProps) {
  // 主区的外层已有会话 key。侧聊切标签会复用父树，需要在这里隔离文本、IME、附件和菜单。
  const scope=useContext(ConvoScopeContext);
  return <DraftComposer key={scope??"main"} {...viewProps}/>;
}

function DraftComposer(viewProps: ComposerCoreProps) {
  const fromSubmission = useComposerCoreSubmission(viewProps);
  const {
    requestCreateMicroApp, goInstallMicroApp, pickSlashItem, changeModel, changeReasoning, pickMode,
    changeApprovalMode, historyLoadFailed, hasSendContent, canSend, handleCancel, sending, handleSend, modeOptions,
    shownMode, modeMeta, modeShort, modeTone, cycleMode, extItems, pickExt, editQueued, sessionProject,
    effectivePendingApproval, pendingSource, isQuestionMode, isApprovalMode, placeholderText,
  } = fromSubmission;
  const { handleComposerWheel, addFiles, handlePaste, handleDrop, insertSkill } = fromSubmission.fromAttachments;
  const {
    sessionModelId, activeEffort, usagePct, activeProjects, activeProjectId, filteredSkills, microAppEmpty,
    slashItems, slashVisible, selectedSlashIndex, kbScrollRef, pickAtItem, resizeTextarea,
  } = fromSubmission.fromAttachments.fromSuggestions;
  const {
    t, isHome, taRef, fileRef, isRunning, queueMessageMode, turnRunning, currentSessionId, busy, models,
    queuedInputs, isCompacting, usage, approvalQueueLength, goalText, goalStatus, goalTurnsUsed, goalArmed,
    setGoalArmed, setToolbarEl, goalPillVisible, goalMaxTurns, cancelGoal, completeGoal, input, setInput,
    attachments, setAttachments, refs, setRefs, approvalMode, updateQueuedInput, flushQueuedInput, respondApproval,
    composerBrowserRefs, removeComposerBrowserRef, browserRefPreview, setBrowserRefPreview, uploading,
    fileFailures, setFileFailures, dragOver, setDragOver, showModels, setShowModels, setShowSlash, setSlashIndex,
    setSlashQuery, showPlus, setShowPlus, plusBtnRef, modeChipRef, showApprovalMenu, setShowApprovalMenu, showAt,
    setShowAt, setAtIndex, setAtQuery, slashListId, mentionListId, mentions, atItems, selectedAtIndex,
    disabledMcpCount, showSkills, setShowSkills, skillIndex, setSkillIndex, setSkillQuery, closeFloats,
    slashMenuRef, skillMenuRef, atMenuRef,
  } = fromSubmission.fromAttachments.fromSuggestions.fromContext;

  return (
    <div
      className={`composer${dragOver ? " drag-over" : ""}${isHome ? " composer-home" : ""}`}
      onDragOver={(e) => {
        if (isQuestionMode) return;
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={(e) => {
        e.preventDefault();
        setDragOver(false);
      }}
      onDrop={handleDrop}
    >
      {isHome && <TaskStarters onPick={(prompt) => {
        // plan-20261212-1：快捷任务仅填入草稿，已有文字和附件保留，发送仍由用户确认。
        setInput((draft) => draft.trim() ? `${draft}\n${prompt}` : prompt);
        taRef.current?.focus({ preventScroll: true });
      }} />}
      {!isHome && historyLoadFailed && <Button variant="ghost" size="xs" onClick={() => { if (currentSessionId != null) void useChatStore.getState().switchSession(currentSessionId); }}>重新加载消息</Button>}
      {/* plan-20261009-ui U2：运行中继续发送的消息排在输入卡上方的独立托盘（原先挤在卡内顶部） */}
      {!isHome && !isQuestionMode && !isApprovalMode && (
        <QueueTray
          items={queuedInputs}
          onFlush={(id) => void flushQueuedInput(id)}
          onRemove={(id) => updateQueuedInput(id, null)}
          onEdit={editQueued}
        />
      )}

      {/* plan-282-1434（B1）：原「计划已就绪」横幅（.composer-plan-bar）已删除。
          确认/取消动作移入计划卡内部下方居中（见 PlanCard 的 footer）——
          此前确认入口在输入框上方、计划内容在消息流里，两者分离，视线要来回跳；
          且该横幅与卡片"待确认"徽标语义重复。 */}

      {/* plan-75-332: 需要审批时把输入框主体替换为 ApprovalCard（与提问卡同构）——
          旧的全屏遮罩弹窗（.approval-overlay）已删除。 */}
      {isQuestionMode ? (
        <QuestionWizardBox
          key={effectivePendingApproval!.approvalId}
          approvalId={effectivePendingApproval!.approvalId}
          detail={effectivePendingApproval!.detail}
          onCancel={() => respondApproval(effectivePendingApproval!.approvalId, false)}
          onSubmit={(answers, files) => respondApproval(effectivePendingApproval!.approvalId, true, false, answers, "session", files)}
        />
      ) : isApprovalMode ? (
        <ApprovalCard
          approvalId={effectivePendingApproval!.approvalId}
          detail={effectivePendingApproval!.detail}
          onDeny={() => respondApproval(effectivePendingApproval!.approvalId, false)}
          onAllowOnce={() => respondApproval(effectivePendingApproval!.approvalId, true)}
          onAlwaysAllow={(scope) =>
            respondApproval(effectivePendingApproval!.approvalId, true, true, undefined, scope)}
          queuedCount={Math.max(0, approvalQueueLength - 1)}
          source={pendingSource}
        />
      ) : (
        <div className={`composer-main${dragOver ? " is-drag-over" : ""}`}>
          {/* plan-282-1421（图4）：拖拽提示内联在输入卡内（不再外挂虚线遮罩）——
              外挂遮罩挂在 .composer 上（含 32px 横向内距）会与真实输入卡错位一圈，
              且与卡片圆角/贴条态圆角对不上。现在边框由 .composer-main 自己承载。 */}
          {dragOver && (
            <div className="composer-drop-hint">
              <IconPaperclip size={16} />
              {/* plan-633-2604（R3）：明确支持拖文件夹（此前只写"添加附件"，用户不会想到可以拖目录） */}
              <span>松开以添加任意格式文件或文件夹</span>
            </div>
          )}
          {/* 紧凑内嵌浏览器标注胶囊块：小巧精致不占空间，点击弹出详情预览 Modal（对齐图 2）
              plan-621-2572：原生 title 迁移为统一 Tooltip */}
          {composerBrowserRefs.length > 0 && (
            <div className="composer-browser-refs">
              {composerBrowserRefs.map((ref) => (
                <Tooltip key={ref.id} content="点击查看标注详情预览">
                  <div
                    className={`composer-browser-ref-card kind-${ref.kind}`}
                    onClick={() => setBrowserRefPreview(ref)}
                  >
                    {ref.thumbUrl ? (
                      <img
                        src={resolveFileUrl(ref.thumbUrl)}
                        alt="缩略图"
                        className="composer-ref-chip-thumb"
                      />
                    ) : (
                      <div className="composer-ref-chip-icon">
                        {ref.kind === "element" && <IconTarget size={13} />}
                        {ref.kind === "screenshot" && <IconImage size={13} />}
                        {ref.kind === "dom" && <IconCode size={13} />}
                        {ref.kind === "console" && <IconTerminal size={13} />}
                        {(ref.kind === "page" || ref.kind === "diagnostic" || ref.kind === "selection") && <IconSparkles size={13} />}
                      </div>
                    )}
                    <div className="composer-ref-card-info">
                      <span className="ref-chip-kind-label">
                        {BROWSER_REF_LABEL[ref.kind]}
                      </span>
                      <span className="composer-ref-card-page">{ref.pageTitle}</span>
                      {ref.selector && <span className="composer-ref-card-selector">{ref.selector}</span>}
                      {ref.note && <span className="composer-ref-card-note-brief">· {ref.note}</span>}
                    </div>
                      <IconButton
                        size="xs"
                        title="移除此标注"
                        icon={<IconX size={11} />}
                        onClick={(e) => {
                          e.stopPropagation();
                          removeComposerBrowserRef(ref.id);
                        }}
                      />
                  </div>
                </Tooltip>
              ))}
            </div>
          )}

          <AttachmentFailures failures={fileFailures}
            onRemove={(i) => setFileFailures((previous) => previous.filter((_, index) => index !== i))} />
          <ComposerAttachments files={attachments} sessionId={currentSessionId} uploading={uploading}
            onRemove={(index) => setAttachments((prev) => prev.filter((_, i) => i !== index))} />
          {/* plan-671: 目标胶囊——输入框内顶部（排队胶囊上方），复用胶囊语言（对齐 zcode 低打扰）。
              plan-676: 首页变体仅 label+文本+移除（无轮次计数/完成打勾——会话未创建无续跑语义） */}
          {/* plan-128-518：目标待命——已选「目标」模式但还没发送，提示“下一条消息就是目标”，可点 × 退出 */}
          {goalArmed && !goalPillVisible && (
            <div className="goal-pill">
              <span className="goal-pill-label">目标</span>
              <span className="goal-pill-text">下一条消息将作为目标，自动推进直到达成</span>
              <Tooltip content="退出目标模式">
                <button className="goal-pill-btn" onClick={() => setGoalArmed(false)} aria-label="退出目标模式" type="button">
                  <IconX size={11} />
                </button>
              </Tooltip>
            </div>
          )}
          {goalPillVisible && (
            <Tooltip content={goalText ?? ""}>
              <div
                className={`goal-pill${isRunning ? " running" : ""}${goalStatus === "completed" ? " done" : ""}`}
              >
                <span className="goal-pill-label">
                  {goalStatus === "completed" ? "已完成" : isRunning ? "推进中" : "目标"}
                </span>
                <span className="goal-pill-text">{goalText}</span>
                {goalStatus === "active" && !isHome && (
                  <span className="goal-pill-count">{goalTurnsUsed}/{goalMaxTurns}</span>
                )}
                {goalStatus === "active" && !isHome && (
                  <Tooltip content="确认目标已达成（停止自动续跑）">
                    <button
                      className="goal-pill-btn"
                      onClick={completeGoal}
                      aria-label="确认目标已达成"
                      type="button"
                    >
                      <IconCheck size={11} />
                    </button>
                  </Tooltip>
                )}
                {goalStatus === "active" && (
                  <Tooltip content={isHome ? t("composer.remove_goal") : t("composer.cancel_goal")}>
                    <button
                      className="goal-pill-btn"
                      onClick={cancelGoal}
                      aria-label={isHome ? t("composer.remove_goal") : t("composer.cancel_goal")}
                      type="button"
                    >
                      <IconX size={11} />
                    </button>
                  </Tooltip>
                )}
              </div>
            </Tooltip>
          )}
          {/* plan-238-1210 (A2): 引用 chips 行（@文件 / $技能）——不再内嵌进输入文本，
              从结构上消除"透明 textarea + 标签高亮层"的排版错位问题。 */}
          {refs.length > 0 && (vueChips ? <ChipPort view={{
            kind:"refs",rows:refs,remove:i=>setRefs(prev=>prev.filter((_,idx)=>i!==idx)),
          }}/> :
            <div className="composer-refs">
              {refs.map((r, i) => {
                const removeTip = r.kind === "file" ? "移除文件引用"
                  : r.kind === "session" ? "移除会话引用"
                  : r.kind === "dir" ? "移除文件夹引用"
                  : r.kind === "mcp" ? "移除连接器引用"
                  : r.kind === "plugin" ? "移除插件引用"
                  : r.kind === "microapp" ? "移除微应用引用"
                  : r.kind === "ui-selection" ? "移除交互方案引用"
                  : "移除技能引用";
                return (
                  <Tooltip key={`${r.kind}-${r.value}-${i}`} content={r.kind === "session" ? `${r.label} · ${r.project_label || "会话"} · #${r.value}` : r.value}>
                    <span
                      className={`composer-ref-chip composer-ref-${r.kind}`}
                    >
                      <span className="composer-ref-icon">
                        {/* plan-282-1441（#9）：四类引用用不同图标区分（文件/技能/连接器/插件）
                            plan-633-2604（R3）：拖入的文件夹用文件夹图标 */}
                        {r.kind === "file" ? <IconFileText size={12} />
                          : r.kind === "session" ? <IconMessageSquare size={12} />
                          : r.kind === "dir" ? <IconFolder size={12} />
                          : r.kind === "mcp" ? <IconPlug size={12} />
                          : r.kind === "plugin" ? <IconPuzzle size={12} />
                          : r.kind === "microapp" ? <IconBox size={12} />
                          : r.kind === "ui-selection" ? <IconLayoutGrid size={12} />
                          : <IconSparkles size={12} />}
                      </span>
                      <span className="composer-ref-name">{r.label}</span>
                      <Tooltip content={removeTip}>
                        <button
                          type="button"
                          className="composer-ref-remove"
                          aria-label={removeTip}
                          onClick={() => setRefs((prev) => prev.filter((_, idx) => idx !== i))}
                        >
                          <IconX size={10} />
                        </button>
                      </Tooltip>
                    </span>
                  </Tooltip>
                );
              })}
            </div>
          )}
          <PromptPort field={taRef} view={{
            text:input, placeholder:placeholderText, expanded:showAt || slashVisible,
            controls:showAt ? mentionListId : slashVisible ? slashListId : undefined,
            selected:showAt && atItems.length ? `${mentionListId}-${selectedAtIndex}` : slashVisible && slashItems.length ? `${slashListId}-${selectedSlashIndex}` : undefined,
          }} paste={handlePaste} wheel={handleComposerWheel} draw={resizeTextarea}
            change={el=>{
              const v = el.value;
              setInput(v);
              const pos = el.selectionStart;
              const slashMatch = v.slice(0, pos).match(/(?:^|\s)\/([^\s]*)$/);
              setShowSlash(Boolean(slashMatch));
              setSlashQuery(slashMatch ? slashMatch[1].toLowerCase() : "");
              if (slashMatch) setSlashIndex(0);
              // @ 文件搜索：提示 @ 后面的查询词
              const atMatch = v.slice(0, pos).match(/@([^\s]*)$/);
              if (atMatch) {
                setShowAt(true);
                setAtQuery(atMatch[1].toLowerCase());
                setAtIndex(0);

              } else {
                setShowAt(false);
                setAtQuery("");
              }
              // 会话 229: $ 技能补全菜单（与 /、@ 菜单互斥）
              const skillMatch = v.slice(0, pos).match(/\$([^\s]*)$/);
              if (skillMatch) {
                setShowSkills(true);
                setSkillQuery(skillMatch[1].toLowerCase());
                setSkillIndex(0);
                setShowSlash(false);
                setSlashQuery("");
                setShowAt(false);
              } else {
                setShowSkills(false);
                setSkillQuery("");
              }
            }}
            press={e=>{
              // plan-20261009-ui U2：Shift+Tab 在「智能体 → 计划 → 只读」间循环（+ 浮窗内有提示）
              if (e.key === "Tab" && e.shiftKey && !slashVisible && !showSkills && !showAt) {
                e.preventDefault();
                cycleMode();
                return;
              }
              // plan-238-1210 (A2): 文本中不再有 @/$ 引用片段（已改为 chips），
              // 原"整词删除拦截"随之移除——Backspace/Delete 回归原生行为。
              if (slashVisible) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setSlashIndex((i) => (i + 1) % Math.max(1, slashItems.length));
                  kbScrollRef.current = "slash";
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setSlashIndex((i) => (i - 1 + Math.max(1, slashItems.length)) % Math.max(1, slashItems.length));
                  kbScrollRef.current = "slash";
                  return;
                }
                if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey && !e.altKey) {
                  e.preventDefault();
                  if (slashItems.length > 0) pickSlashItem(slashItems[selectedSlashIndex]);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setShowSlash(false);
                  return;
                }
              }
              // 会话 229: $ 技能补全菜单键盘导航
              if (showSkills) {
                const n = filteredSkills.length;
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setSkillIndex((i) => (i + 1) % Math.max(1, n));
                  kbScrollRef.current = "skill";
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setSkillIndex((i) => (i - 1 + Math.max(1, n)) % Math.max(1, n));
                  kbScrollRef.current = "skill";
                  return;
                }
                if (e.key === "Enter" && !e.shiftKey && !e.altKey && n > 0) {
                  e.preventDefault();
                  insertSkill(filteredSkills[Math.min(skillIndex, n - 1)].name, false);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setShowSkills(false);
                  return;
                }
              }
              if (showAt) {
                const n = atItems.length;
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  setAtIndex((i) => (i + (e.key === "ArrowDown" ? 1 : -1) + Math.max(1, n)) % Math.max(1, n));
                  kbScrollRef.current = "at";
                  return;
                }
                if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey && !e.altKey) {
                  e.preventDefault();
                  if (n > 0) pickAtItem(atItems[selectedAtIndex]);
                  return;
                }
                if (e.key === "Escape") { e.preventDefault(); setShowAt(false); return; }
              }
              const enterDelivery = resolveEnterDelivery({
                key: e.key,
                altKey: e.altKey,
                shiftKey: e.shiftKey,
                ctrlKey: e.ctrlKey,
                metaKey: e.metaKey,
                queueMode: queueMessageMode,
                isTurnRunning: turnRunning,
              });
              if (enterDelivery != null) {
                e.preventDefault();
                void handleSend(enterDelivery);
                return;
              }
              if (e.key === "Escape") {
                setShowSlash(false);
                setSlashQuery("");
                setShowAt(false);
                setShowSkills(false);
                // 没有菜单可关时，Esc = 取消本轮已选引用：chip 属于「这一次的意图」，
                // 不能留到下一轮（否则下一条消息又会带上同一枚引用）。
                setRefs((prev) => (prev.length > 0 ? [] : prev));
              }
            }}
          />
          {/* plan-20261009-ui U2：工具条重做——
              左：+（模式 / 目标 / 插件·技能·连接器）· 附件 · 执行模式胶囊 · 权限模式胶囊；
              右：上下文圆环（会话）· 模型与思考深度（plan-20261025-composer 合并为一枚无图标文字触发器）·
              发送/停止/排队（同一按钮形变）。已移除语音按钮（功能未实现）。 */}
          <div className="composer-toolbar cc-toolbar" ref={setToolbarEl}>
            <div className="composer-tools-left cc-tools-left">
              <div className="cc-anchor">
                <Tooltip content="模式、目标与拓展" side="top" disabled={showPlus}>
                  <button
                    ref={plusBtnRef}
                    type="button"
                    className={"cc-plus" + (showPlus ? " is-open" : "")}
                    aria-haspopup="menu"
                    aria-expanded={showPlus}
                    aria-label="模式、目标与拓展"
                    onClick={() => { const next = !showPlus; closeFloats(); setShowPlus(next); }}
                  >
                    <IconPlusX open={showPlus} size={16} />
                  </button>
                </Tooltip>
                <PlusMenu
                  open={showPlus}
                  onClose={() => setShowPlus(false)}
                  anchorRefs={[plusBtnRef, modeChipRef]}
                  modes={modeOptions}
                  mode={shownMode}
                  onModeChange={pickMode}
                  exts={extItems}
                  onPickExt={pickExt}
                />
              </div>
              <Tooltip content={t("composer.attach_tip")} side="top">
                <button type="button" className="cc-icon-btn" aria-label={t("composer.attach_tip")} onClick={() => fileRef.current?.click()}>
                  <IconPaperclip size={16} />
                </button>
              </Tooltip>
              <Tooltip content={t("composer.mode_title") + "：" + modeShort + " · Shift+Tab 切换"} side="top" disabled={showPlus}>
                <button
                  ref={modeChipRef}
                  type="button"
                  className={"cc-chip cc-mode-chip tone-" + modeTone + (showPlus ? " is-open" : "")}
                  aria-label={t("composer.mode_title") + "：" + modeShort}
                  onClick={() => { const next = !showPlus; closeFloats(); setShowPlus(next); }}
                >
                  {modeMeta ? modeMeta.icon(14) : customModeIcon(14)}
                  <span className="cc-chip-label">{modeShort}</span>
                </button>
              </Tooltip>
              <ApprovalPicker
                open={showApprovalMenu}
                onToggle={() => { const next = !showApprovalMenu; closeFloats(); setShowApprovalMenu(next); }}
                onClose={() => setShowApprovalMenu(false)}
                value={approvalMode}
                onChange={changeApprovalMode}
              />
              <input
                ref={fileRef}
                type="file"
                multiple
                style={{ display: "none" }}
                onChange={(e) => {
                  if (e.target.files) void addFiles(e.target.files);
                  e.target.value = "";
                }}
              />
            </div>
            <div className="composer-right cc-tools-right">
              {!isHome && (
                <div className="composer-usage">
                  <UsageRing pct={usagePct} usage={usage} compacting={isCompacting} />
                </div>
              )}
              <ModelEffortPicker
                models={models}
                value={sessionModelId}
                onChange={changeModel}
                open={showModels}
                onToggle={() => { const next = !showModels; closeFloats(); setShowModels(next); }}
                onClose={() => setShowModels(false)}
                effort={activeEffort}
                onEffortChange={changeReasoning}
              />
              {/* plan-547 → plan-20261009-ui U2：发送 / 停止 / 排队为同一个按钮的三种形态（图标弹性形变，位置不跳）——
                  空闲：发送；执行中（含后台工作流 / 子代理）且输入为空：停止；主代理轮次运行中有输入：加入排队；仅后台执行时有输入：直接发送。 */}
              {(() => {
                // 执行中：输入为空 → 停止（中断主代理、子代理与工作流）；主代理轮次运行中有输入 → 跟随「队列消息」设置；仅后台执行时有输入 → 直接发送
                // plan-723-3029 R3：hint 存在（切回会话的复位窗口）时与真在跑同构；渲染态仍只认 isRunning，不受 hint 影响。
                const sendState = resolveSendButtonState({
                  isHome,
                  busy,
                  isTurnRunning: turnRunning,
                  hasContent: hasSendContent,
                  uploading,
                  queueMode: queueMessageMode,
                });
                const tip = sending && sendState !== "stop"
                  ? "正在提交消息…"
                  : uploading
                  ? "附件上传中，请稍候…"
                  : sendState === "stop"
                  ? "停止：中断主代理、子代理与工作流"
                  : turnRunning
                  ? (queueMessageMode === "immediate"
                      ? "直接发送（Enter）· 排队入列（Alt+Enter）"
                      : "排队入列（Enter）· 直接发送（Alt+Enter）")
                  : "发送（Enter）";
                return (
                  <Tooltip content={tip} side="top">
                    <button
                      type="button"
                      className={"cc-send is-" + sendState}
                      disabled={sendState !== "stop" && (!canSend || sending)}
                      aria-label={tip}
                      onClick={() => (sendState === "stop" ? handleCancel() : void handleSend(queueMessageMode))}
                    >
                      <IconSendStop mode={sendState} size={16} />
                    </button>
                  </Tooltip>
                );
              })()}
            </div>
          </div>
        </div>
      )}

      {/* plan-20261009-ui U2：输入卡左下——当前工作区（首页可选；会话开始后只读展示） */}
      {!isQuestionMode && !isApprovalMode && (
        <div className="cc-under">
          <WorkspaceChip
            projects={activeProjects}
            currentId={isHome ? activeProjectId ?? null : sessionProject?.id ?? null}
            locked={!isHome}
            branch={!isHome && sessionProject?.is_worktree ? sessionProject.worktree_branch ?? null : null}
            onSelect={(id) => useChatStore.setState({ currentProjectId: id })}
          />
        </div>
      )}

      {/* plan-282-1421（图4）：原 .composer-drag-overlay 外挂虚线遮罩已移除，
          拖拽提示改由 .composer-main.is-drag-over 的边框 + 卡内 .composer-drop-hint 承载。 */}

      {/* 浏览器标注详情预览弹窗（对齐图 2） */}
      <Modal
        open={browserRefPreview !== null}
        onClose={() => setBrowserRefPreview(null)}
        title={
          browserRefPreview
            ? `${BROWSER_REF_LABEL[browserRefPreview.kind]} · ${browserRefPreview.pageTitle}`
            : "标注预览"
        }
        width={720}
      >
        {browserRefPreview && (
          <div className="browser-ref-preview-modal">
            {browserRefPreview.thumbUrl && (
              <div className="browser-ref-preview-shot-wrap">
                <Tooltip content="点击查看大图">
                  <img
                    src={resolveFileUrl(browserRefPreview.thumbUrl)}
                    alt="标注截图"
                    className="browser-ref-preview-shot"
                    onClick={() => {
                      const u = browserRefPreview.thumbUrl;
                      if (u) {
                        openGallery(
                          [{ url: resolveFileUrl(u), name: `${browserRefPreview.pageTitle || "标注"}-截图.png` }],
                          0,
                        );
                      }
                    }}
                  />
                </Tooltip>
              </div>
            )}
            <div className="browser-ref-preview-details">
              <div className="browser-ref-preview-row">
                <span className="browser-ref-preview-label">来源</span>
                <span className="browser-ref-preview-value">{browserRefPreview.url}</span>
              </div>
              {browserRefPreview.selector && (
                <div className="browser-ref-preview-row">
                  <span className="browser-ref-preview-label">CSS 选择器</span>
                  <code className="browser-ref-preview-code">{browserRefPreview.selector}</code>
                </div>
              )}
              {browserRefPreview.text && <div className="browser-ref-preview-note">{browserRefPreview.text}</div>}
              {browserRefPreview.note && <div className="browser-ref-preview-note">{browserRefPreview.note}</div>}
            </div>
          </div>
        )}
      </Modal>

      <div className="mention-anchor">
        <Collapse open={slashVisible} lazy>
          <CommandMenu ref={slashMenuRef} items={slashItems} index={selectedSlashIndex} listId={slashListId}
            disabledMcpCount={disabledMcpCount} microAppEmpty={microAppEmpty}
            onIndex={(i) => { kbScrollRef.current = null; setSlashIndex(i); }} onPick={pickSlashItem}
            onCreateMicroApp={requestCreateMicroApp} onInstallMicroApp={goInstallMicroApp}
            onClose={() => setShowSlash(false)} onManageExtensions={() => {
              setShowSlash(false);
              window.dispatchEvent(new CustomEvent("chatcoder:open-settings", { detail: { tab: "extensions" } }));
            }} />
        </Collapse>
      </div>

      {showSkills && filteredSkills.length > 0 && (
        <div className="composer-menu composer-slash" ref={skillMenuRef}>
          <div className="composer-menu-title">技能（$）</div>
          {filteredSkills.map((s, idx) => (
            <button
              key={`s-${s.id}`}
              className={idx === skillIndex ? "active" : ""}
              onMouseEnter={() => { kbScrollRef.current = null; setSkillIndex(idx); }}
              onClick={() => insertSkill(s.name, false)}
            >
              <IconBox size={12} />
              <strong>${s.name}</strong>
              <span>{s.display_name || s.description || ""}</span>
            </button>
          ))}
        </div>
      )}

      <div className="mention-anchor">
        <Collapse open={showAt} lazy>
          <MentionMenu ref={atMenuRef} model={mentions} index={selectedAtIndex} listId={mentionListId}
            onFocusInput={() => setTimeout(() => taRef.current?.focus(), 0)}
            onIndex={(i) => { kbScrollRef.current = null; setAtIndex(i); }} onPick={pickAtItem} onClose={() => setShowAt(false)} />
        </Collapse>
      </div>

      {/* plan-75-332: 原「普通工具审批弹窗」（.approval-overlay 遮罩 + 四按钮卡片）已删除——
          审批改为 ApprovalCard 直接替换输入框主体（见上方渲染分支），
          四个动作（拒绝 / 允许一次 / 本会话始终允许 / 全局始终允许）全部保留。 */}
    </div>
  );
}

export { type ComposerCoreProps, type ComposerRefKind, type ComposerRef, buildRefsSuffix } from "./ComposerCore.shared";
