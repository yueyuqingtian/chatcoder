/** InteractiveUiCard —— 消息流内嵌可交互界面与多版式比选卡片（plan-interactive-ui）。
 *
 *  职责：
 *  1. 解析 `present_ui` 工具调用的归一化载荷（优先取 `tool.result` 的 `ui_payload`，
 *     兼容运行中 `runningToolResults` 实时结果与历史参数回退）；
 *  2. 多版式支持「标签页 / 并排对比网格」切换，单选 / 多选勾选态持久化到 localStorage，
 *     虚拟列表滚动卸载后勾选与批注不丢失；
 *  3. 源码查看走 `ChatCollapse` 平滑高度过渡，大窗查看走 `Dialog`；
 *  4. 决策底栏支持「填入输入框」（注入 `ui-selection` chip）与「选定并继续」（直发下一轮）。
 */
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useMemo, useState } from "react";
import type { MessageOut } from "@chatcoder/shared";
import type { ComposerRefOut } from "../../api/client";
import { useChatStore } from "../../store/chat";
import { draftOwner, useDraftsStore, type ComposerRefDraft } from "../../store/drafts";
import { notify } from "../../store/toast";
import { IconCheck, IconCode, IconCopy, IconMaximize, IconSpinner } from "../icons";
import { Button, Dialog, Input, Tooltip } from "../ui";
import { ChatCollapse } from "./ChatCollapse";
import { InteractiveSandbox } from "./InteractiveSandbox";
import { legacyExtras } from "../../plugins/TranscriptExtras";
import { PickPort, TabsPort, ToolsPort } from "../../plugins/TranscriptExtrasVariants";
import { useScoped, useScopedGetter } from "./convoScope";
import {
    KIND_SUB_LABEL, SourceCodePane, buildSelectionDetail, getSavedSelection, kindIcon, normalizePayload,
    summarizeBridgeAction, type PersistedSelection, writeSavedSelection,
  } from "./InteractiveUiCard.shared";

type Props={ callKey:string;msg:MessageOut;result?:MessageOut;live?:boolean };
export const InteractiveUiCard=memo(function InteractiveUiCard(props:Props){
  const sid=useScoped("currentSessionId");
  const stamp=useDraftsStore(s=>sid==null?undefined:s.getDraft(String(sid))?.sessionStamp);
  // 会话编号和调用名均可能复用；无归属的旧批注不自动附到新的选择上。
  const {msg,callKey}=props;
  const key=JSON.stringify([sid,stamp??null,msg.session_id,msg.created_at,msg.id,callKey]);
  return <OwnedInteractive key={key} {...props} storageKey={key}/>;
});

function OwnedInteractive({callKey,msg,result,live=false,storageKey}:Props&{storageKey:string}){
  const sessionId=useScoped("currentSessionId");
  const readScope=useScopedGetter();
  const mounted=useRef(false);
  const inFlight=useRef(false);
  useLayoutEffect(()=>{mounted.current=true;return ()=>{mounted.current=false;};},[]);
  const ownsDraft=draftOwner(String(sessionId));
  const valid=()=>mounted.current&&ownsDraft()&&sessionId!=null&&readScope().currentSessionId===sessionId;
  const sendTurn = useScoped("sendTurn");
  const liveResult = useChatStore((s) => s.runningToolResults[callKey]);

  const payload = useMemo(() => {
    const rc = (result?.content ?? {}) as Record<string, unknown>;
    const callArgs = (msg.content?.args && typeof msg.content.args === "object"
      ? msg.content.args : {}) as Record<string, unknown>;
    return (
      normalizePayload(liveResult?.ui_payload)
      ?? normalizePayload(rc.ui_payload)
      ?? normalizePayload(callArgs)
    );
  }, [liveResult, result, msg]);

  const [savedState, setSavedState] = useState<PersistedSelection>(() => (
    getSavedSelection(storageKey) ?? { checkedIds: [], note: "", submitted: null, updatedAt: 0 }
  ));


  const updateSaved = useCallback((updater: (prev: PersistedSelection) => PersistedSelection) => {
    setSavedState((prev) => {
      const next = { ...updater(prev), updatedAt: Date.now() };
      writeSavedSelection(storageKey, next);
      return next;
    });
  }, [storageKey]);

  const [layout, setLayout] = useState<"tabs" | "grid">(() => payload?.layout ?? "tabs");
  const [viewingId, setViewingId] = useState<string>(() => (
    savedState.checkedIds[0] ?? payload?.variants[0]?.id ?? ""
  ));
  const [showSource, setShowSource] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [modalCopied, setModalCopied] = useState(false);
  const [sending, setSending] = useState(false);
  const [stageOverflow, setStageOverflow] = useState(false);
  const [bridgeMsg, setBridgeMsg] = useState<{ summary: string; raw: unknown; action: string } | null>(null);

  useEffect(() => {
    setStageOverflow(false);
  }, [viewingId, layout]);

  useEffect(() => {
    if(payload?.layout)setLayout(payload.layout);
  }, [payload?.layout]);
  useEffect(() => {
    if (!payload) return;
    setViewingId((cur) => {
      if (cur && payload.variants.some((v) => v.id === cur)) return cur;
      return savedState.checkedIds.find((id) => payload.variants.some((v) => v.id === id))
        ?? payload.variants[0]?.id
        ?? "";
    });
  }, [payload, savedState.checkedIds]);

  const resultContent = (result?.content ?? {}) as Record<string, unknown>;
  const failed = (resultContent.ok === false || liveResult?.ok === false) && !payload;
  const errText = failed
    ? String(resultContent.error || resultContent.output || liveResult?.output_preview || "交互界面生成失败").trim()
    : "";

  if (failed) {
    return (
      <div className="turn-item turn-item-iui">
        <div className="iui-canvas">
          <div className="iui-error-bar">{errText}</div>
        </div>
      </div>
    );
  }

  if (!payload) {
    return (
      <div className="turn-item turn-item-iui">
        <div className="iui-canvas" aria-busy={live}>
          <div className="iui-skeleton">
            {live && <IconSpinner size={14} />}
            <span>{live ? "正在生成可交互界面…" : "正在加载交互界面…"}</span>
          </div>
        </div>
      </div>
    );
  }

  const variants = payload.variants;
  const current = variants.find((v) => v.id === viewingId) ?? variants[0];
  const rawChecked = savedState.checkedIds.filter((id) => variants.some((v) => v.id === id));
  const isMulti = variants.length > 1;
  const sel = payload.selection;
  const submitted = savedState.submitted;

  // plan-seamless-flow-ui：单选模式下自动对齐当前查看的版式，消除「切换标签后再找勾选按钮」的折返操作
  const effectiveCheckedIds = sel.enabled && sel.mode === "single" && !submitted
    ? (rawChecked.length > 0 ? [rawChecked[0]] : [current.id])
    : rawChecked;
  const checkedSet = new Set(effectiveCheckedIds);
  const chosenVariants = variants.filter((v) => checkedSet.has(v.id));

  const toggleVariantCheck = (vid: string) => {
    if (submitted) return;
    updateSaved((prev) => {
      if (sel.mode === "single") {
        return { ...prev, checkedIds: [vid] };
      }
      const has = prev.checkedIds.includes(vid);
      return {
        ...prev,
        checkedIds: has ? prev.checkedIds.filter((x) => x !== vid) : [...prev.checkedIds, vid],
      };
    });
    setViewingId(vid);
  };

  const handleVariantTabClick = (vid: string) => {
    setViewingId(vid);
    if (!sel.enabled || submitted) return;
    if (sel.mode === "single") {
      updateSaved((prev) => ({ ...prev, checkedIds: [vid] }));
    }
  };

  const buildRefPayload = (): ComposerRefOut => {
    const labels = chosenVariants.map((v) => v.label);
    return {
      kind: "ui-selection",
      value: `${payload.title} · ${chosenVariants.map((v) => v.id).join("+")}`,
      label: labels.join("、"),
      detail: buildSelectionDetail(payload, chosenVariants, callKey),
    };
  };

  const handleFillComposer = () => {
    if (!valid()||chosenVariants.length===0||inFlight.current) return;
    const refOut = buildRefPayload();
    const note = savedState.note.trim();
    const draftKey = sessionId != null ? String(sessionId) : "home";
    const drafts = useDraftsStore.getState();
    const prevRefs = drafts.getDraft(draftKey)?.refs ?? [];
    const nextItem: ComposerRefDraft = {
      kind: "ui-selection",
      value: refOut.value,
      label: refOut.label,
      detail: refOut.detail,
    };
    const existIdx = prevRefs.findIndex((r) => r.kind === "ui-selection" && r.value === refOut.value);
    const nextRefs = existIdx >= 0
      ? prevRefs.map((r, i) => (i === existIdx ? nextItem : r))
      : [...prevRefs, nextItem];
    drafts.patchDraft(draftKey, { refs: nextRefs });

    window.dispatchEvent(new CustomEvent("chatcoder:composer-ui-selection", {
      detail: {
        sessionId,
        value: refOut.value,
        label: refOut.label,
        detailText: refOut.detail,
        note,
      },
    }));
    notify.success("已填入输入框，可继续补充说明后发送");
  };

  // sendTurn 无回执并不表示发送成功，仅确切轮次号或已进入队列可以锁定选择。
  async function submit(content:string,refs?:ComposerRefOut[]){
    let queued=false;
    const id=await sendTurn(content,undefined,undefined,undefined,undefined,refs,"queue",()=>{queued=true;});
    return valid()&&(queued||(typeof id==="number"&&id>0));
  }

  const handleConfirmAndContinue = async () => {
    if (!valid()||chosenVariants.length===0||sending||inFlight.current) return;
    inFlight.current=true;
    setSending(true);
    try {
      const refOut = buildRefPayload();
      const note = savedState.note.trim();
      const labels = chosenVariants.map((v) => v.label);
      const userPrompt = note || `就按选定的「${labels.join("、")}」方案继续完善并实现。`;
      const suffix = `已选交互方案：${refOut.label}（${refOut.value}）`;
      if(!await submit(`${userPrompt}\n\n${suffix}`,[refOut]))return;
      updateSaved((prev) => ({
        ...prev,
        submitted: {
          ids: chosenVariants.map((v) => v.id),
          labels,
          note,
        },
      }));
    } catch (e) {
      if(valid())notify.error(`发送失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      inFlight.current=false;
      if(valid())setSending(false);
    }
  };

  const handleSendBridge = async () => {
    if (!valid()||!bridgeMsg||sending||inFlight.current) return;
    inFlight.current=true;
    setSending(true);
    try {
      let jsonText = "";
      try {
        jsonText = JSON.stringify(bridgeMsg.raw);
      } catch {
        jsonText = String(bridgeMsg.raw ?? "");
      }
      const prompt = `基于交互界面「${payload.title}」（${current.label}）触发的动作 ${bridgeMsg.action || "interact"}：${bridgeMsg.summary}`
        + (jsonText && jsonText !== "{}" ? `\n参数：\`${jsonText.slice(0, 600)}\`` : "");
      if(await submit(prompt))setBridgeMsg(current=>current===bridgeMsg?null:current);
    } catch (e) {
      if(valid())notify.error(`发送失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      inFlight.current=false;
      if(valid())setSending(false);
    }
  };

  const handleSandboxAction = (action: string, raw: unknown) => {
    setBridgeMsg({
      action,
      raw,
      summary: summarizeBridgeAction(action, raw),
    });
  };

  const currentChecked = checkedSet.has(current.id);
  const metaSub = isMulti
    ? `${variants.length} 套版式${sel.enabled ? (sel.mode === "multiple" ? " · 多选" : " · 单选") : ""}`
    : KIND_SUB_LABEL[payload.kind];

  const primaryConfirmText = sel.confirm_label !== "选定并继续"
    ? sel.confirm_label
    : (sel.mode === "single" && chosenVariants.length === 1
      ? `选用「${chosenVariants[0].label}」并继续`
      : "选定并继续");

  const legacy=legacyExtras();
  const pick=sel.enabled&&!submitted;
  const single=sel.mode==="single";
  const variantTabs=(title:string)=><TabsPort title={title} pick={pick} single={single}
    tabs={variants.map(v=>({
      label:v.label,id:v.id,picked:checkedSet.has(v.id),current:v.id===current.id,
      select:()=>pick&&!single?toggleVariantCheck(v.id):handleVariantTabClick(v.id),
    }))}/>;
  const actionToolbar = !legacy ? (
    <ToolsPort multi={isMulti} grid={layout==="grid"} source={showSource}
      inspect={()=>setShowSource(v=>!v)} expand={()=>setModalOpen(true)}
      layout={grid=>setLayout(grid?"grid":"tabs")}/>
  ) : (
    <div className={`iui-eyebrow-tools${isMulti ? " is-always" : ""}`}>
      {isMulti && (
        <div className="iui-seg" role="tablist" aria-label="版式排列方式">
          <button
            type="button"
            role="tab"
            aria-selected={layout === "tabs"}
            className={`iui-seg-btn${layout === "tabs" ? " is-active" : ""}`}
            onClick={() => setLayout("tabs")}
          >
            单览
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={layout === "grid"}
            className={`iui-seg-btn${layout === "grid" ? " is-active" : ""}`}
            onClick={() => setLayout("grid")}
          >
            并排
          </button>
        </div>
      )}
      <Tooltip content={showSource ? "收起源码" : "查看源码"} side="top">
        <button
          type="button"
          className={`md-code-action-btn${showSource ? " is-active" : ""}`}
          aria-label={showSource ? "收起源码" : "查看源码"}
          aria-expanded={showSource}
          onClick={() => setShowSource((v) => !v)}
        >
          <IconCode size={14} />
        </button>
      </Tooltip>
      <Tooltip content="大窗查看" side="top">
        <button
          type="button"
          className="md-code-action-btn"
          aria-label="大窗查看"
          onClick={() => setModalOpen(true)}
        >
          <IconMaximize size={13} />
        </button>
      </Tooltip>
    </div>
  );

  return (
    <div className="turn-item turn-item-iui">
      {/* plan-seamless-flow-ui：去外壳无边框画布，直接以 --bg-panel 为底，融入消息流阅读节奏 */}
      <article className="iui-canvas" aria-label={payload.title}>
        {(!isMulti || layout === "grid") ? (
          <div className="iui-eyebrow">
            <div className="iui-eyebrow-left">
              <span className="iui-eyebrow-icon" aria-hidden="true">{kindIcon(payload.kind)}</span>
              <span className="iui-eyebrow-title">{payload.title}</span>
              <span className="iui-eyebrow-kind">{metaSub}</span>
            </div>
            {actionToolbar}
          </div>
        ) : (
          <div className="iui-compare-header">
            {payload.title !== "交互界面" && (
              <div className="iui-eyebrow-left iui-eyebrow-compact">
                <span className="iui-eyebrow-icon" aria-hidden="true">{kindIcon(payload.kind)}</span>
                <span className="iui-eyebrow-title">{payload.title}</span>
                <span className="iui-eyebrow-kind">{metaSub}</span>
              </div>
            )}
            <div className="iui-compare-bar">
              {!legacy?variantTabs("切换预览版式"):(<div className="iui-tab-list" role="tablist" aria-label="切换预览版式">
                {variants.map((v) => {
                  const viewing = v.id === current.id;
                  const picked = checkedSet.has(v.id);
                  return (
                    <button
                      key={v.id}
                      type="button"
                      role="tab"
                      aria-selected={viewing}
                      className={`iui-variant-pill${viewing ? " is-viewing" : ""}${picked ? " is-picked" : ""}`}
                      onClick={() => {
                        if (sel.enabled && sel.mode === "multiple" && !submitted) {
                          toggleVariantCheck(v.id);
                        } else {
                          handleVariantTabClick(v.id);
                        }
                      }}
                    >
                      {sel.enabled && !submitted && (
                        <span className={`iui-pick-dot${sel.mode === "single" ? " is-radio" : ""}`} aria-hidden="true">
                          {picked && <IconCheck size={9} />}
                        </span>
                      )}
                      <span>{v.label}</span>
                    </button>
                  );
                })}
              </div>)}
              {actionToolbar}
            </div>
          </div>
        )}

        <div className={`iui-stage-seamless${stageOverflow && (layout === "tabs" || !isMulti) ? " is-overflowing" : ""}`}>
          {layout === "tabs" || !isMulti ? (
            <>
              <InteractiveSandbox
                key={current.id}
                html={current.html}
                cacheKey={`${callKey}:${current.id}`}
                minHeight={current.height ? Math.min(240, current.height) : 96}
                maxHeight={680}
                title={`${payload.title} · ${current.label}`}
                onAction={handleSandboxAction}
                onOverflowChange={setStageOverflow}
              />
              {stageOverflow && (
                <div className="iui-overflow-fade">
                  <Button size="xs" variant="secondary" onClick={() => setModalOpen(true)}>
                    大窗查看完整内容
                  </Button>
                </div>
              )}
            </>
          ) : (
            <div className="iui-grid">
              {variants.map((v) => {
                const checked = checkedSet.has(v.id);
                return (
                  <div key={v.id} className={`iui-grid-cell${checked ? " is-checked" : ""}`}>
                    {!legacy?(
                      <PickPort label={v.label} pick={pick} single={single} picked={checked}
                        select={()=>toggleVariantCheck(v.id)} expand={()=>{setViewingId(v.id);setModalOpen(true);}}/>
                    ):(<div className="iui-grid-head">
                      {sel.enabled && !submitted ? (
                        <button
                          type="button"
                          className={`iui-grid-pick${checked ? " is-checked" : ""}`}
                          onClick={() => toggleVariantCheck(v.id)}
                          aria-pressed={checked}
                        >
                          <span className={`iui-pick-dot${sel.mode === "single" ? " is-radio" : ""}`}>
                            {checked && <IconCheck size={9} />}
                          </span>
                          <span className="iui-grid-pick-label">{v.label}</span>
                        </button>
                      ) : (
                        <span className="iui-grid-pick-label">{v.label}</span>
                      )}
                      <Tooltip content="大窗查看此版式" side="top">
                        <button
                          type="button"
                          className="md-code-action-btn"
                          aria-label={`大窗查看 ${v.label}`}
                          onClick={() => { setViewingId(v.id); setModalOpen(true); }}
                        >
                          <IconMaximize size={13} />
                        </button>
                      </Tooltip>
                    </div>)}
                    <div className="iui-grid-sandbox">
                      <InteractiveSandbox
                        html={v.html}
                        cacheKey={`${callKey}:grid:${v.id}`}
                        minHeight={v.height ? Math.min(200, v.height) : 96}
                        maxHeight={380}
                        title={`${payload.title} · ${v.label}`}
                        onAction={handleSandboxAction}
                      />
                    </div>
                    {v.summary && <div className="iui-grid-note">{v.summary}</div>}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {(layout === "tabs" || !isMulti) && (current.summary || payload.description) && (
          <div className="iui-caption">{current.summary || payload.description}</div>
        )}

        <ChatCollapse open={showSource}>
          <SourceCodePane source={current.html} filePath={current.file_path} />
        </ChatCollapse>

        <ChatCollapse open={Boolean(bridgeMsg)}>
          {bridgeMsg && (
            <div className="iui-bridge-strip">
              <span>{bridgeMsg.summary}</span>
              <div className="iui-bridge-actions">
                <Button size="xs" variant="ghost" disabled={sending} onClick={() => setBridgeMsg(null)}>
                  忽略
                </Button>
                <Button size="xs" variant="primary" loading={sending} onClick={() => void handleSendBridge()}>
                  发给 AI
                </Button>
              </div>
            </div>
          )}
        </ChatCollapse>

        {sel.enabled && (
          submitted ? (
            <div className="iui-done-strip">
              <span className="iui-done-label">
                <IconCheck size={13} />
                <span>
                  已选定：{submitted.labels.join("、")}
                  {submitted.note ? `（${submitted.note}）` : ""}
                </span>
              </span>
              <Button
                size="xs"
                variant="secondary"
                onClick={() => updateSaved((prev) => ({ ...prev, submitted: null }))}
              >
                重新选择
              </Button>
            </div>
          ) : (
            <div className="iui-decide-dock">
              {sel.mode === "multiple" && (
                <span className="iui-picked-badge">
                  已选 <strong>{chosenVariants.length > 0 ? chosenVariants.map((v) => v.label).join("、") : "未选择"}</strong>
                </span>
              )}
              {sel.allow_note && (
                <Input
                  size="sm"
                  className="iui-note-input"
                  value={savedState.note}
                  placeholder="可选：补充调整意见（如：把主色换成天空蓝）…"
                  aria-label="补充调整意见"
                  onChange={(e) => {
                    const val = e.target.value;
                    updateSaved((prev) => ({ ...prev, note: val }));
                  }}
                />
              )}
              <div className="iui-decide-actions">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={chosenVariants.length === 0 || sending}
                  onClick={handleFillComposer}
                >
                  填入输入框
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={chosenVariants.length === 0}
                  loading={sending}
                  onClick={() => void handleConfirmAndContinue()}
                >
                  {primaryConfirmText}
                </Button>
              </div>
            </div>
          )
        )}
      </article>

      <Dialog
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        className="iui-modal-dialog"
        bodyClassName="iui-modal-body"
        title={
          <span className="iui-modal-title-row">
            <span className="iui-modal-kind">{KIND_SUB_LABEL[payload.kind]}</span>
            <span className="iui-modal-title-text">
              {payload.title}{isMulti ? ` · ${current.label}` : ""}
            </span>
          </span>
        }
        subtitle={current.summary || payload.description || undefined}
        width={1400}
        actions={
          <div className="iui-modal-head-actions">
            {sel.enabled && !submitted && sel.mode === "multiple" && (
              <button
                type="button"
                className={`iui-pick-btn${currentChecked ? " is-picked" : ""}`}
                onClick={() => toggleVariantCheck(current.id)}
                aria-pressed={currentChecked}
              >
                <span className="iui-pick-dot">
                  {currentChecked && <IconCheck size={9} />}
                </span>
                <span>{currentChecked ? "已勾选此版式" : "勾选此版式"}</span>
              </button>
            )}
            <Tooltip content={modalCopied ? "已复制到剪贴板" : "复制当前源码"} side="bottom">
              <button
                type="button"
                className={`md-code-copy-btn${modalCopied ? " copied" : ""}`}
                aria-label={modalCopied ? "已复制源码" : "复制当前源码"}
                onClick={() => {
                  if (!current.html) return;
                  void navigator.clipboard?.writeText(current.html).then(() => {
                    setModalCopied(true);
                    window.setTimeout(() => setModalCopied(false), 1600);
                  }).catch(() => {});
                }}
              >
                {modalCopied ? <IconCheck size={14} /> : <IconCopy size={14} />}
              </button>
            </Tooltip>
          </div>
        }
        footer={sel.enabled && !submitted ? (
          <div className="iui-modal-footer">
            <span className="iui-picked-badge">
              已选 <strong>{chosenVariants.length > 0 ? chosenVariants.map((v) => v.label).join("、") : "未选择"}</strong>
            </span>
            <div className="iui-decide-actions">
              <Button
                size="sm"
                variant="secondary"
                disabled={chosenVariants.length === 0 || sending}
                onClick={() => { handleFillComposer(); setModalOpen(false); }}
              >
                填入输入框
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={chosenVariants.length === 0}
                loading={sending}
                onClick={() => { setModalOpen(false); void handleConfirmAndContinue(); }}
              >
                {primaryConfirmText}
              </Button>
            </div>
          </div>
        ) : undefined}
      >
        {isMulti && (
          <div className="iui-modal-tabs">
            {!legacy?variantTabs("大窗切换版式"):(<div className="iui-tab-list" role="tablist" aria-label="大窗切换版式">
              {variants.map((v) => {
                const viewing = v.id === current.id;
                const picked = checkedSet.has(v.id);
                return (
                  <button
                    key={v.id}
                    type="button"
                    role="tab"
                    aria-selected={viewing}
                    className={`iui-variant-pill${viewing ? " is-viewing" : ""}${picked ? " is-picked" : ""}`}
                    onClick={() => {
                      if (sel.enabled && sel.mode === "multiple" && !submitted) {
                        toggleVariantCheck(v.id);
                      } else {
                        handleVariantTabClick(v.id);
                      }
                    }}
                  >
                    {sel.enabled && !submitted && (
                      <span className={`iui-pick-dot${sel.mode === "single" ? " is-radio" : ""}`} aria-hidden="true">
                        {picked && <IconCheck size={9} />}
                      </span>
                    )}
                    <span>{v.label}</span>
                  </button>
                );
              })}
            </div>)}
          </div>
        )}
        <div className="iui-modal-stage">
          <InteractiveSandbox
            key={`modal:${current.id}`}
            html={current.html}
            fillHeight
            flush={false}
            title={`${payload.title} · 大窗预览`}
            onAction={handleSandboxAction}
          />
        </div>
      </Dialog>
    </div>
  );
}

export { type UiVariant, type UiSelectionConfig, type UiPayload } from "./InteractiveUiCard.shared";
