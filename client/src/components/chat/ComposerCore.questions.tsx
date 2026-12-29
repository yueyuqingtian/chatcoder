import { useRef, useState, useEffect, useLayoutEffect } from "react";
import { questionEnterIndex } from "./questionKeyboard";
import { getPastedFiles } from "./composerPaste";
import { ComposerAttachments, uploadComposerFiles } from "./ComposerAttachments";
import {
    emptyQuestionDraft, rejectQuestionSubmission, startQuestionSubmission, updateQuestionDraft, useQuestionDrafts,
    type QuestionAnswer, type QuestionAnswers, type QuestionAttachments,
  } from "../../store/questionDrafts";
import { IconPaperclip, IconChevronLeft, IconChevronRight, IconCheck } from "../icons";
import { createPortal } from "react-dom";
import { useScoped } from "./convoScope";
import { splitDroppedEntries } from "../../utils/dirDrop";
import { Button, Tooltip, Collapse } from "../ui";
import { normalizeQuestionOption, supportsFieldSizing } from "./ComposerCore.shared";

function QuestionWizardBox({
  approvalId,
  detail,
  onCancel,
  onSubmit,
}: {
  /** plan-238-1188: 作答草稿在 store 中按 approvalId 键控，必须显式传入。 */
  approvalId: string;
  detail: Record<string, unknown>;
  onCancel: () => void;
  onSubmit: (answers: QuestionAnswers, files: QuestionAttachments) => boolean;
}) {
  const draft = useQuestionDrafts((state) => state[approvalId]) ?? emptyQuestionDraft;
  const sessionId = useScoped("currentSessionId");
  const { answers, uploading, submitting, error } = draft;
  const stepIndex = draft.step;
  const questionKey = String(stepIndex);
  const customText = draft.custom[questionKey] ?? "";
  const files = draft.files[questionKey] ?? [];
  const customInputRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const wizardRef = useRef<HTMLDivElement>(null);
  const setCustomText = (text: string) => updateQuestionDraft(approvalId, (current) => ({
    custom: { ...current.custom, [questionKey]: text }, error: "",
  }));
  const addFiles = async (selected: File[]) => {
    if (!selected.length || submitting) return;
    updateQuestionDraft(approvalId, (current) => ({ uploading: current.uploading + 1, error: "" }));
    const { uploaded, failures } = await uploadComposerFiles(selected);
    if (!useQuestionDrafts.getState()[approvalId]) return;
    updateQuestionDraft(approvalId, (current) => ({
      files: { ...current.files, [questionKey]: [...(current.files[questionKey] ?? []), ...uploaded] },
      uploading: current.uploading - 1,
      ...(failures.length ? { error: failures.join("；") } : {}),
    }));
  };
  // plan-278-1391: 选项浮窗——单行截断的长选项在悬停/键盘聚焦时完整展示。
  const [optTip, setOptTip] = useState<
    { text: string; top: number; left: number; maxWidth: number; placement: "top" | "bottom" } | null
  >(null);

  /** 仅当选项文本确实被单行截断时才弹浮窗（短选项不打扰）。 */
  const showOptTip = (
    e: React.MouseEvent<HTMLButtonElement> | React.FocusEvent<HTMLButtonElement>,
    text: string,
  ) => {
    const btn = e.currentTarget;
    const span = btn.querySelector<HTMLElement>(".question-wizard-opt-text");
    const el = span ?? btn;
    if (el.scrollWidth <= el.clientWidth + 1) {
      setOptTip(null);
      return;
    }
    const r = btn.getBoundingClientRect();
    const maxWidth = Math.min(560, Math.max(180, window.innerWidth * 0.9));
    // 粗略估算高度用于决定向上/向下翻转（真实高度由 CSS max-height + 滚动兜底）
    const estH = Math.min(240, Math.ceil(text.length / 42) * 18 + 18);
    const spaceBelow = window.innerHeight - r.bottom - 8;
    const placement: "top" | "bottom" =
      spaceBelow < estH && r.top - 8 - estH > 0 ? "top" : "bottom";
    const left = Math.min(Math.max(8, r.left), Math.max(8, window.innerWidth - maxWidth - 8));
    setOptTip({
      text,
      top: placement === "top" ? r.top - 6 : r.bottom + 6,
      left,
      maxWidth,
      placement,
    });
  };
  const hideOptTip = () => setOptTip(null);

  const writeDraft = (next: { stepIndex: number; answers: Record<string, QuestionAnswer> }) => {
    updateQuestionDraft(approvalId, () => ({ step: next.stepIndex, answers: next.answers }));
  };

  const questions = (Array.isArray(detail.questions) ? detail.questions : []) as Array<{
    question?: unknown;
    options?: unknown;
    allow_custom?: unknown;
    multiple?: unknown;
  }>;
  const total = questions.length;
  const currentQ = questions[stepIndex] ?? {};
  // v36 紧急修复：选项统一归一化为文本——模型曾把 options 写成 [{label, description}] 对象，
  // 直接渲染对象会抛 React #31 把整个应用打成错误页。
  const currentOptions = Array.isArray(currentQ.options)
    ? (currentQ.options as unknown[]).map(normalizeQuestionOption)
    : [];
  const allowCustom = currentQ.allow_custom !== false;
  /** 多选题：ta3 官方 schema 用 multiple 表达「可同时选多个」，其他供应商也可能写 multiSelect */
  const multiple = currentQ.multiple === true || currentQ.multiple === "true"
    || (currentQ as { multiSelect?: unknown }).multiSelect === true;
  /** 是否渲染自定义输入行：
   *  1) 多选题始终保留一行「补充自定义输入」（勾选项之外还能自己写）；
   *  2) 模型只提开放式问题、不给选项时也必须有输入行——否则选项区整块不渲染，
   *     卡片只剩「忽略」可用（用户实测）。 */
  const showCustom = allowCustom || currentOptions.length === 0;
  /** 当前题已存的答案：单选/自定义输入是字符串，多选是「勾选选项 + 自定义补充」的数组 */
  const rawAnswer = answers[String(stepIndex)];
  const answerList = Array.isArray(rawAnswer)
    ? rawAnswer.map((x) => String(x ?? "")).filter((x) => x.trim() !== "")
    : typeof rawAnswer === "string" && rawAnswer !== "" ? [rawAnswer] : [];
  /** 已勾选的选项——按选项原始顺序排列，勾选/回填的位置都稳定 */
  const pickedOptions = currentOptions.filter((opt) => answerList.includes(opt));
  /** 答案里的自定义补充（不在选项内的文本） */
  const answerCustom = customText;
  /** 单选等价物：选中项或自定义文本（多选态下不参与导航） */
  const currentAnswer = multiple ? "" : (answerList[0] ?? "");

  /** 自定义回答高度随内容自适应（上限见 CSS 的 max-height）。
   *  原生支持 field-sizing（见 supportsFieldSizing）时高度由浏览器按内容算，这里直接跳过；
   *  兜底分支按「当前文本 + 题号」重算：此前内联 height 只在 onChange 写入，
   *  切到下一题文本被清空后高度仍是上一题的多行值（用户反馈「换题不回落为 1 行」）。 */
  useLayoutEffect(() => {
    if (supportsFieldSizing) return;
    const el = customInputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [customText, stepIndex, showCustom]);

  /** 键盘高亮项下标：0..选项数-1 为选项，紧随其后的一行为自定义回答（无自定义行时不会落到它上） */
  const customIdx = currentOptions.length;
  const optionCount = currentOptions.length + (showCustom ? 1 : 0);
  /** 切题时的高亮落点：该题已有答案则落在答案上（回到上一题可直接回车确认原答案），否则第一项 */
  const initialKbIndex = (): number => {
    if (multiple) {
      const pickedIdx = currentOptions.findIndex((opt) => pickedOptions.includes(opt));
      if (pickedIdx >= 0) return pickedIdx;
      return answerCustom && showCustom ? customIdx : 0;
    }
    const i = currentOptions.indexOf(currentAnswer);
    if (i >= 0) return i;
    return currentAnswer && showCustom ? customIdx : 0;
  };
  /** 高亮状态记下「在哪一题、停在哪一项」：题号一变就回到该题的默认落点。
   *  这里用派生而不是 effect 重置——切题（如点「上一题」）后紧跟的按键，不能读到还没重置的旧下标。 */
  const [kbState, setKbState] = useState<{ step: number; idx: number } | null>(null);
  const kbIndex = kbState && kbState.step === stepIndex ? kbState.idx : initialKbIndex();
  const setKbIndex = (idx: number) => setKbState({ step: stepIndex, idx });

  /** 多选答案：按选项原始顺序收集勾选项，自定义补充追加在末尾（空串不入列） */
  const buildMultiAnswer = (picked: string[], custom: string): string[] => {
    const ordered = currentOptions.filter((opt) => picked.includes(opt));
    const extra = custom.trim();
    return extra ? [...ordered, extra] : ordered;
  };
  /** 当前题是否已有可提交的答案：单选看选中项或自定义文本，多选看勾选项与自定义补充 */
  const hasAnswer = files.length > 0 || (multiple
    ? pickedOptions.length > 0 || customText.trim() !== ""
    : !!(customText.trim() || currentAnswer));
  /** 提交一题：末题提交回答，其余跳到下一题（提交成功路径会清空草稿） */
  const commitAnswer = (value: QuestionAnswer) => {
    const current = useQuestionDrafts.getState()[approvalId] ?? emptyQuestionDraft;
    if (current.uploading || current.submitting) return;
    const updated = { ...current.answers, [questionKey]: value };
    if (stepIndex < total - 1) {
      writeDraft({ stepIndex: stepIndex + 1, answers: updated });
      return;
    }
    const missing = questions.findIndex((_, index) => {
      const key = String(index);
      const answer = updated[key];
      return !current.files[key]?.length && !(Array.isArray(answer) ? answer.length : answer?.trim());
    });
    if (missing >= 0) {
      writeDraft({ stepIndex: missing, answers: updated });
      return;
    }
    writeDraft({ stepIndex, answers: updated });
    startQuestionSubmission(approvalId);
    if (!onSubmit(updated, current.files)) {
      rejectQuestionSubmission(approvalId, "会话连接尚未恢复，请稍后重试。");
    }
  };

  const handlePickOption = (opt: string) => {
    if (submitting || uploading > 0) return;
    // 多选：只切换勾选、不跳题——用户还要继续勾其它项或补充自定义输入，由底栏按钮提交
    if (multiple) {
      const picked = pickedOptions.includes(opt)
        ? pickedOptions.filter((x) => x !== opt)
        : [...pickedOptions, opt];
      writeDraft({ stepIndex, answers: { ...answers, [String(stepIndex)]: buildMultiAnswer(picked, customText) } });
      return;
    }
    if (files.length > 0) {
      setCustomText("");
      writeDraft({ stepIndex, answers: { ...answers, [questionKey]: opt } });
      return;
    }
    setCustomText("");
    commitAnswer(opt);
  };

  const handleNextCustom = () => {
    if (multiple) {
      if (!hasAnswer) return;
      commitAnswer(buildMultiAnswer(pickedOptions, customText));
      return;
    }
    const text = customText.trim() || currentAnswer;
    if (!text && !files.length) return;
    commitAnswer(text);
  };

  /** 键盘：Tab / Shift+Tab、↑↓ 切换高亮项，回车确认高亮项（与底部「上下键切换 · 回车确认」一致）。
   *  只在焦点落在页面本身或卡片内时接管；焦点在侧栏输入框、设置页、弹窗等处时不抢按键。
   *  挂到 window 上：提问卡出现后不必先点一下卡片，键盘即可操作。 */
  const kbHandlerRef = useRef<(e: KeyboardEvent) => void>(() => {});
  kbHandlerRef.current = (e: KeyboardEvent) => {
    const ae = document.activeElement;
    if (ae && ae !== document.body && !wizardRef.current?.contains(ae)) return;
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey || optionCount === 0) return;
    if (ae?.closest("[data-question-control]") || (e.key === "Tab" && ae !== document.body)) return;
    // 自定义回答已含换行：上下键交给光标在多行文本内移动，不抢占选项导航
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && ae === customInputRef.current && customText.includes("\n")) return;
    const hl = questionEnterIndex(kbIndex, optionCount, customIdx, ae === customInputRef.current);
    if (e.key === "Tab" || e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const back = e.key === "ArrowUp" || (e.key === "Tab" && e.shiftKey);
      const nextIdx = back ? (hl - 1 + optionCount) % optionCount : (hl + 1) % optionCount;
      setKbIndex(nextIdx);
      // plan-20261105-question-custom：离开输入行时释放焦点，让显式导航后的回车仍能选择选项。
      if (nextIdx !== customIdx && ae === customInputRef.current) customInputRef.current?.blur();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (e.repeat) return; // 按住回车的自动重复不连续确认多道题
      if (hl < customIdx) {
        handlePickOption(currentOptions[hl]);
      } else if (multiple ? hasAnswer : (files.length > 0 || customText.trim())) {
        // 多选：停在自定义行回车即提交（勾选项 + 自定义补充）；单选沿用「有输入才提交」
        handleNextCustom();
      } else {
        // 自定义行还没有输入：回车只把焦点交给输入框，不替用户确认别处的答案
        customInputRef.current?.focus();
      }
    }
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => kbHandlerRef.current(e);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const taskTag = String(detail.task_tag || detail.agent_name || "问答偏好");

  return (
    <div className="composer-question-wizard" ref={wizardRef}
      onDragOver={(event) => {
        if (!showCustom || !event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
      }}
      onDrop={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!showCustom) return;
        const dropped = splitDroppedEntries(event.dataTransfer);
        if (dropped.dirs.length) {
          updateQuestionDraft(approvalId, () => ({ error: "请选择文件作为回答附件。" }));
        }
        void addFiles(dropped.files);
      }}>
      <div className="question-wizard-header">
        <div className="question-wizard-title-group">
          <span className="question-wizard-tag">{taskTag}</span>
          <Tooltip content={String(currentQ.question ?? "")}>
            <span className="question-wizard-title-text">
              {String(currentQ.question ?? "请确认执行偏好")}
            </span>
          </Tooltip>
        </div>
        <div className="question-wizard-pager">
          {/* 题型标注：多选题（ta3 官方 multiple）与单选在交互上完全不同，卡片必须自带说明 */}
          <span className={`question-wizard-mode${multiple ? " is-multiple" : ""}`}>
            {currentOptions.length ? (multiple ? "多选" : "单选") : "开放题"}
          </span>
          <Tooltip content="上一题">
            <button
              type="button"
              className="question-wizard-pager-btn"
              data-question-control
              disabled={submitting || stepIndex === 0}
              onClick={() => writeDraft({ stepIndex: Math.max(0, stepIndex - 1), answers })}
              aria-label="上一题"
            >
              <IconChevronLeft size={13} />
            </button>
          </Tooltip>
          <span>
            {stepIndex + 1}/{total}
          </span>
          <Tooltip content="下一题">
            <button
              type="button"
              className="question-wizard-pager-btn"
              data-question-control
              disabled={submitting || stepIndex >= total - 1}
              onClick={() => writeDraft({ stepIndex: Math.min(total - 1, stepIndex + 1), answers })}
              aria-label="下一题"
            >
              <IconChevronRight size={13} />
            </button>
          </Tooltip>
        </div>
      </div>

      {(currentOptions.length > 0 || showCustom) && (
        <div className="question-wizard-options" data-multiple={multiple ? "true" : undefined}>
          {currentOptions.map((opt, optIdx) => {
            const isSelected = multiple ? pickedOptions.includes(opt) : currentAnswer === opt;
            return (
              // S16（plan-41-197）：移除原生 title——它与自定义浮窗（showOptTip）同时出现，
              // 聚焦/悬停时会叠两个提示框（用户反馈“两处展示浮窗”）。
              <button
                key={opt}
                type="button"
                className={`question-wizard-opt-btn${isSelected ? " selected" : ""}${kbIndex === optIdx ? " is-kb" : ""}`}
                onClick={() => handlePickOption(opt)}
                disabled={submitting || uploading > 0}
                aria-pressed={multiple ? isSelected : undefined}
                onMouseEnter={(e) => showOptTip(e, opt)}
                onMouseLeave={hideOptTip}
                onFocus={(e) => showOptTip(e, opt)}
                onBlur={hideOptTip}
              >
                <span className="question-wizard-opt-num">{optIdx + 1}.</span>
                <span className="question-wizard-opt-text">{opt}</span>
                {/* 多选：右侧固定槽位的勾选标记（槽位常驻，切换不抖） */}
                {multiple && (
                  <span className="question-wizard-opt-check" aria-hidden="true">
                    {isSelected && <IconCheck size={11} />}
                  </span>
                )}
              </button>
            );
          })}

          {showCustom && (
            <div className={`question-wizard-custom-row${kbIndex === customIdx ? " is-kb" : ""}`}>
              {/* plan-20261118-question-answer-layout：附件和正文共用边界，切题时按题更新折叠内容。 */}
              <Collapse key={questionKey} open={files.length > 0 || uploading > 0} lazy className="question-wizard-attachments">
                <ComposerAttachments files={files} sessionId={sessionId} uploading={uploading > 0}
                  onRemove={submitting ? undefined : (index) => updateQuestionDraft(approvalId, (current) => ({
                    files: { ...current.files, [questionKey]: (current.files[questionKey] ?? []).filter((_, i) => i !== index) },
                    error: "",
                  }))} />
              </Collapse>
              <div className="question-wizard-custom-line">
                <label className="question-wizard-custom-editor">
                  {currentOptions.length > 0 && (
                    <span className="question-wizard-opt-num" aria-hidden="true">{currentOptions.length + 1}.</span>
                  )}
                  <textarea
                    ref={customInputRef}
                    className="question-wizard-custom-input"
                    rows={1}
                    aria-label="自定义回答"
                    placeholder={currentOptions.length === 0 ? "输入回答" : multiple ? "补充说明" : "输入自定义回答"}
                    value={customText}
                    disabled={submitting}
                    onPaste={(event) => {
                      const pasted = getPastedFiles(event.clipboardData);
                      if (pasted.length) {
                        event.preventDefault();
                        event.stopPropagation();
                        void addFiles(pasted);
                      }
                    }}
                    onChange={(e) => {
                      const text = e.target.value;
                      setCustomText(text);
                      writeDraft({ stepIndex, answers: {
                        ...answers, [questionKey]: multiple ? buildMultiAnswer(pickedOptions, text) : text,
                      } });
                      setKbIndex(customIdx);
                    }}
                    onFocus={() => setKbIndex(customIdx)}
                  />
                </label>
                <Tooltip content="添加回答附件">
                  <Button type="button" variant="ghost" size="xs" iconOnly data-question-control
                    icon={<IconPaperclip size={14} />} aria-label="添加回答附件" disabled={submitting}
                    onClick={() => fileInputRef.current?.click()} />
                </Tooltip>
              </div>
              <input ref={fileInputRef} type="file" multiple hidden
                onChange={(event) => {
                  const selected = Array.from(event.currentTarget.files ?? []);
                  event.currentTarget.value = "";
                  void addFiles(selected);
                }} />
            </div>
          )}
        </div>
      )}
      {error && <div className="question-wizard-error" role="alert">{error}</div>}

      <div className="question-wizard-footer">
        <div className="question-wizard-hint">
          <span>{currentOptions.length > 0 ? (multiple ? "上下键切换 · 回车勾选" : "上下键切换 · 回车确认") : "回车确认"}</span>
          {showCustom && <span>Shift+回车换行</span>}
        </div>
        <div className="question-wizard-actions">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onCancel}
            disabled={submitting}
            data-question-control
          >
            忽略
          </Button>
          {/* plan-20261020-pts：原借用计划卡私有按钮类 .plan-inline-confirm（已随计划卡重做删除），改用统一按钮 */}
          <Button
            variant="primary"
            size="sm"
            onClick={handleNextCustom}
            disabled={!hasAnswer || uploading > 0 || submitting}
            loading={submitting}
            data-question-control
          >
            {stepIndex < total - 1 ? "继续" : "提交回答"}
          </Button>
        </div>
      </div>
      {/* plan-278-1391: 选项全文浮窗（portal 到 body，避免被输入框容器裁剪） */}
      {optTip && createPortal(
        <div
          className="question-wizard-opt-tooltip"
          role="tooltip"
          style={{
            top: optTip.top,
            left: optTip.left,
            maxWidth: optTip.maxWidth,
            transform: optTip.placement === "top" ? "translateY(-100%)" : undefined,
          }}
        >
          {optTip.text}
        </div>,
        document.body,
      )}
    </div>
  );
}

export { QuestionWizardBox };
