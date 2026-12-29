/** plan-20261213-collab-queue-attachments：全功能协作输入框——排队消息、@成员、接力/并行切换、文件引用、/命令、会话内模型切换与上下文环。 */
import { IconArrowRight, IconAt, IconFileText, IconLayers, IconPaperclip, IconRingProgress, IconTerminal } from "../icons";
import { FileIcon } from "../iconkit/FileIcon";
import { IconSendStop } from "../iconkit/MorphIcons";
import { WorkspaceChip } from "../composer/WorkspaceChip";
import { Button, Collapse, Input, Popover, Textarea, Tooltip } from "../ui";
import { action, Avatar, AvatarStack, icon } from "./Common";
import { CollabQueueTray } from "./CollabQueueTray";
import { QueueRecovery } from "../../plugins/RoomQueue";
import { modeLabel, names } from "./model";
import { ResourceActions, ResourceChips } from "./ComposerResources";
import { ModelSwitcher } from "./ModelSwitcher";
import { Approval } from "./Progress";
import { SessionMentionContent } from "./SessionMentionPopover";
import { type Props } from "./Composer.shared";
import { useComposerDraft } from "./Composer.Draft";

export function Composer(viewProps: Props) {
  const fromDraft = useComposerDraft(viewProps);
  const listId = "co-" + viewProps.room.id + "-mentions";
  const {
    room, last, queue, submitting, error, issue, mode, onSend, onFlushQueued, onRemoveQueued, onEditQueued,
    onAssign, onSettings, onError, promptRef, id, members, projects, project, draft, setDraft, quote, setQuote,
    refs, pick, setPick, selected, setSelected, slashMode, setSlashMode, setSlashQueryMatches, slashIdx,
    setSlashIdx, fileOpen, setFileOpen, sessionMode, setSessionMode, atQuery, setAtQuery, sessionHits,
    setSessionHits, sessionIdx, setSessionIdx, fileQuery, setFileQuery, fileHits, fileLoading, fileIdx, setFileIdx,
    fileList, slashList, sessionList, slashOpen, sessionOpen, reveal, pickTrigger, slashTrigger, fileTrigger,
    sessionTrigger, single, unknown, running, stopping, requestStop, invalidTarget, input, effectiveTargets,
    inputIssue, sessionRefs, canSubmit, sendButtonMode, canSwitchMode, focusAgent, targetedSubset, recipientsLabel,
    mentionItems, slashItems, ringData, mention, runSlash, addRef, removeRef, toggleSessionRef, syncInputPopovers,
    cycleMode, ringColor,
  } = fromDraft;

  return (
    <div className="co-bottom co-width" {...input.drop}>
      {(error || issue) && (
        <div role="alert" className="co-error-banner">
          {error || issue}
        </div>
      )}

      <Collapse open={Boolean(last?.pending)} lazy>
        {last?.pending && (
          <Approval
            key={last.pending.id}
            pending={last.pending}
            id={id}
            queueCount={last.pending_list?.length ?? 1}
          />
        )}
      </Collapse>

      <QueueRecovery room={room} focus={() => promptRef.current?.focus()} />
      <CollabQueueTray
        items={queue}
        running={running}
        onFlush={onFlushQueued}
        onRemove={onRemoveQueued}
        onEdit={onEditQueued}
      />

      <div className={"composer-main co-composer" + (input.dragOver ? " is-drag-over" : "")}>
        {input.dragOver && <div className="composer-drop-hint">
          <IconPaperclip size={16} /><span>松开以添加图片/附件，或引用项目内文件夹</span>
        </div>}
        <Popover
          open={pick}
          onClose={() => setPick(false)}
          ignoreRefs={[pickTrigger, promptRef]}
          role="listbox"
          aria-label="选择收件成员"
          className="co-picker co-member-pop"
          placement="top-start"
        >
          <div className="co-pop-title">选择收件成员</div>
          <Button
            block
            size="sm"
            variant="ghost"
            onClick={() => {
              onAssign();
              setPick(false);
            }}
            role="option"
            aria-selected={selected === -1}
            onMouseEnter={() => setSelected(-1)}
            icon={icon("team", 15)}
          >
            {mode === "orchestrated" ? "全员规划编排" : mode === "parallel" ? "全员并行对照" : "全员顺序接力"}
          </Button>
          {mentionItems.map((m, i) => (
            <Button
              block
              size="sm"
              key={m.agent}
              variant={selected === i ? "subtle" : "ghost"}
              role="option"
              aria-selected={selected === i}
              onMouseEnter={() => setSelected(i)}
              onClick={() => mention(m.agent)}
            >
              <Avatar agent={m.agent} size={18} />
              <span className="co-grow">
                <b>{names[m.agent]}</b>
                <small className="co-clip">{m.name}</small>
              </span>
            </Button>
          ))}
          <Button
            block
            size="sm"
            variant="ghost"
            icon={icon("message", 15)}
            onClick={() => {
              setPick(false);
              setSessionIdx(0);
              setSessionMode(atQuery || /(?:^|\s)@[^\s]*$/.test(draft) ? "at" : "button");
            }}
          >
            <span className="co-grow">
              <b>引用其他会话上下文…</b>
              <small className="co-clip">读取常规会话或其他协作会话记录</small>
            </span>
          </Button>
        </Popover>

        <Popover
          open={sessionOpen}
          onClose={() => {
            setSessionMode("none");
            setAtQuery("");
          }}
          ignoreRefs={[sessionTrigger, promptRef]}
          aria-label="引用其他会话上下文"
          className={"co-picker co-session-pop" + (sessionMode === "at" ? " is-at-mode" : "")}
          placement="top-start"
        >
          <SessionMentionContent
            open={sessionOpen}
            mode={sessionMode === "at" ? "at" : "button"}
            externalQuery={atQuery}
            roomId={room.id}
            projectId={room.project}
            selected={sessionRefs}
            activeIdx={sessionIdx}
            listRef={sessionList}
            onActiveIdxChange={setSessionIdx}
            onHitsChange={setSessionHits}
            onPick={toggleSessionRef}
            onFocusInput={() => window.setTimeout(() => promptRef.current?.focus(), 0)}
            onClose={() => {
              setSessionMode("none");
              setAtQuery("");
              promptRef.current?.focus();
            }}
          />
        </Popover>

        <Popover
          open={slashOpen}
          onClose={() => {
            setSlashMode("none");
            setSlashQueryMatches(null);
          }}
          ignoreRefs={[slashTrigger, promptRef]}
          role="listbox"
          aria-label="协作快捷命令"
          className="co-picker co-slash-pop"
          placement="top-start"
        >
          <div className="co-pop-title">协作快捷命令</div>
          <div ref={slashList} className="co-slash-options">
            {slashItems.map((item, i) => (
              <Button
                key={item.cmd}
                block
                size="sm"
                variant={slashIdx === i ? "subtle" : "ghost"}
                role="option"
                aria-selected={slashIdx === i}
                onMouseEnter={() => setSlashIdx(i)}
                onClick={() => runSlash(item.cmd)}
              >
                <b className="co-slash-cmd">{item.label}</b>
                <small className="co-grow">{item.desc}</small>
              </Button>
            ))}
          </div>
        </Popover>

        <Popover
          open={fileOpen}
          onClose={() => setFileOpen(false)}
          ignoreRefs={[fileTrigger]}
          className="co-picker co-file-pop"
          placement="top-start"
        >
          <div className="co-pop-title">引用项目文件</div>
          <Input
            autoFocus
            size="sm"
            aria-label="按文件名或路径搜索项目文件"
            placeholder="输入文件名或路径过滤…"
            value={fileQuery}
            onChange={(e) => setFileQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || fileLoading || !fileHits.length) return;
              if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                e.preventDefault();
                const next = (fileIdx + (e.key === "ArrowUp" ? -1 : 1) + fileHits.length) % fileHits.length;
                setFileIdx(next);
                reveal(fileList.current, next);
              } else if (e.key === "Enter" && fileHits[fileIdx]) {
                e.preventDefault();
                addRef(fileHits[fileIdx]);
              }
            }}
            clearable
          />
          <div className="co-file-hits" ref={fileList} role="listbox" aria-label="可引用的文件" aria-busy={fileLoading}>
            {fileLoading && <small className="co-file-empty">搜索中…</small>}
            {!fileLoading && !fileHits.length && <small className="co-file-empty">未找到匹配文件</small>}
            {fileHits.map((f, i) => (
              <Button key={f.path} block size="sm" variant={fileIdx === i ? "subtle" : "ghost"}
                role="option" aria-selected={fileIdx === i} onMouseEnter={() => setFileIdx(i)} onClick={() => addRef(f)}>
                <FileIcon name={f.name} size={15} />
                <span className="co-grow">
                  <b className="co-clip">{f.name}</b>
                  <small className="co-clip">{f.path}</small>
                </span>
              </Button>
            ))}
          </div>
        </Popover>

        <Collapse open={Boolean(quote)} lazy>
          <div className="co-row co-quote">
            <span className="co-clip">
              转交自 {quote && names[quote.source]} · {quote?.text}
            </span>
            {action("取消转交", icon("close", 14), () => setQuote(null))}
          </div>
        </Collapse>

        <ResourceChips input={input} targets={effectiveTargets} issue={inputIssue} />
        <Collapse open={refs.length > 0}>
          <div className="co-refs-strip">
            {refs.map((r) => (
              <span className="co-ref-chip" key={r.path}>
                <FileIcon name={r.name} size={13} />
                <Tooltip content={r.path}>
                  <span className="co-clip">{r.name}</span>
                </Tooltip>
                <Button
                  size="xs"
                  iconOnly
                  icon={icon("close", 11)}
                  aria-label={"移除引用 " + r.name}
                  onClick={() => removeRef(r.path)}
                />
              </span>
            ))}
          </div>
        </Collapse>

        <div className="composer-input-wrap">
        <Textarea
          className="composer-input"
          ref={promptRef}
          rows={1}
          spellCheck={false}
          aria-expanded={pick || slashOpen || sessionOpen}
          aria-controls={sessionMode === "at" ? listId : undefined}
          aria-activedescendant={sessionMode === "at" && sessionHits[sessionIdx] ? listId + "-" + sessionIdx : undefined}
          aria-haspopup="listbox"
          value={draft}
          aria-label="任务内容"
          onPaste={input.paste}
          placeholder={
            running
              ? quote
                ? "补充交接要求，按 Enter 加入排队…"
                : single
                  ? `执行中，继续输入给 ${recipientsLabel} 加入排队…`
                  : "任务执行中，可继续输入、粘贴图片并按 Enter 加入排队…"
              : quote
                ? "补充交接要求…"
                : single
                  ? `发送给 ${recipientsLabel}，支持粘贴截图、@ 引用会话或 / 快捷命令…`
                  : "描述任务，支持粘贴图片、@ 指定成员或引用会话、/ 快捷命令…"
          }
          onChange={(e) => {
            const text = e.target.value;
            setDraft(text);
            onError("");
            syncInputPopovers(text, e.target.selectionStart, true);
          }}
          onClick={(e) => {
            if (sessionMode === "at" || pick || slashMode === "input") {
              syncInputPopovers(draft, e.currentTarget.selectionStart, false);
            }
          }}
          onKeyUp={(e) => {
            if (
              (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") &&
              (sessionMode === "at" || pick || slashMode === "input")
            ) {
              syncInputPopovers(draft, e.currentTarget.selectionStart, false);
            }
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            const select = (e.key === "Enter" || e.key === "Tab") && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey;
            if (e.key === "Escape" && (slashOpen || pick || sessionOpen)) {
              e.preventDefault();
              setSlashMode("none");
              setSlashQueryMatches(null);
              setPick(false);
              setSessionMode("none");
              setAtQuery("");
              return;
            }
            if (slashOpen && slashItems.length) {
              if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                e.preventDefault();
                const next = (slashIdx + (e.key === "ArrowUp" ? -1 : 1) + slashItems.length) % slashItems.length;
                setSlashIdx(next);
                reveal(slashList.current, next);
                return;
              }
              if (select) {
                e.preventDefault();
                runSlash(slashItems[slashIdx]?.cmd ?? slashItems[0].cmd);
                return;
              }
            }
            if (sessionMode === "at") {
              if (!sessionHits.length || e.repeat && select) {
                if (select && e.key === "Enter") e.preventDefault();
                return;
              }
              if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                e.preventDefault();
                const next = (sessionIdx + (e.key === "ArrowUp" ? -1 : 1) + sessionHits.length) % sessionHits.length;
                setSessionIdx(next);
                sessionList.current?.querySelectorAll('[role="option"]')[next]?.scrollIntoView({ block: "nearest" });
                return;
              }
              if (select) {
                e.preventDefault();
                const item = sessionHits[Math.min(sessionIdx, sessionHits.length - 1)];
                if (item) {
                  toggleSessionRef({
                    kind: item.kind,
                    id: item.id,
                    title: item.title,
                    project_name: item.project_name,
                  });
                }
                return;
              }
            }
            if (pick && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
              e.preventDefault();
              // -1 是全员，键盘与鼠标可选范围保持一致。
              const length = mentionItems.length + 1;
              setSelected((selected + 1 + (e.key === "ArrowUp" ? -1 : 1) + length) % length - 1);
            } else if (pick && select) {
              e.preventDefault();
              if (selected >= 0 && mentionItems[selected]) mention(mentionItems[selected].agent);
              else { onAssign(); setPick(false); }
            } else if (select && e.key === "Enter") {
              e.preventDefault();
              if (canSubmit && !e.repeat) onSend();
            }
          }}
        />

        </div>
        <div className="composer-toolbar cc-toolbar co-toolbar">
          <div className="composer-tools-left cc-tools-left co-tb-left">
            <ResourceActions input={input} targets={effectiveTargets} onOpen={() => {
              setFileOpen(false);
              setSessionMode("none");
              setPick(false);
              setSlashMode("none");
            }} />
            <Button
              ref={pickTrigger}
              size="sm"
              className={"cc-chip cc-mode-chip" + (pick ? " is-open" : "") + (targetedSubset ? " is-targeted" : "")}
              variant={pick || targetedSubset ? "subtle" : "ghost"}
              aria-label={"收件成员：" + recipientsLabel}
              aria-expanded={pick}
              disabled={single || Boolean(quote)}
              onClick={() => {
                promptRef.current?.focus({ preventScroll: true });
                setSelected(0);
                setPick(!pick);
                setSlashMode("none");
                setFileOpen(false);
                setSessionMode("none");
              }}
              icon={
                single ? (
                  <Avatar agent={members[0].agent} size={15} />
                ) : targetedSubset ? (
                  <AvatarStack members={effectiveTargets.map((agent) => ({ agent }))} size={15} />
                ) : (
                  <IconAt size={15} />
                )
              }
            >
              <span className="cc-chip-label">{recipientsLabel}</span>
            </Button>

            {canSwitchMode && (
              <Tooltip
                content={
                  mode === "orchestrated"
                    ? "当前：规划编排（规划者按角色拆解步骤并指派执行），点击切换协作模式"
                    : mode === "parallel"
                      ? "当前：并行对照（全员同时独立作答），点击切换协作模式"
                      : "当前：顺序接力（上游交接给下游），点击切换协作模式"
                }
              >
                <Button
                  size="sm"
                  className={"cc-chip co-mode-btn" + (mode !== "relay" ? " is-parallel" : "")}
                  aria-label={"当前协作模式：" + modeLabel[mode] + "，点击切换"}
                  variant={mode !== "relay" ? "subtle" : "ghost"}
                  icon={
                    mode === "orchestrated" ? (
                      icon("cluster", 14)
                    ) : mode === "parallel" ? (
                      <IconLayers size={14} />
                    ) : (
                      <IconArrowRight size={14} />
                    )
                  }
                  onClick={cycleMode}
                >
                  <span className="co-mode-label">
                    {mode === "orchestrated" ? "编排" : mode === "parallel" ? "并行" : "接力"}
                  </span>
                </Button>
              </Tooltip>
            )}

            <Tooltip content={sessionRefs.length ? `引用其他会话上下文（已选 ${sessionRefs.length} 个）` : "引用其他会话上下文（@）"}>
              <Button
                ref={sessionTrigger}
                size="sm"
                iconOnly={sessionRefs.length === 0}
                className={sessionRefs.length > 0 ? "cc-chip co-tb-counted" : undefined}
                variant={sessionOpen || sessionRefs.length > 0 ? "subtle" : "ghost"}
                icon={icon("message", 15)}
                aria-label="引用其他会话上下文"
                onClick={() => {
                  setSessionIdx(0);
                  setSessionMode(sessionOpen ? "none" : "button");
                  setFileOpen(false);
                  setPick(false);
                  setSlashMode("none");
                }}
              >
                {sessionRefs.length > 0 ? <span className="co-tb-count">{sessionRefs.length}</span> : null}
              </Button>
            </Tooltip>

            <Tooltip content={refs.length ? `引用项目文件（已选 ${refs.length} 项）` : "引用项目文件"}>
              <Button
                ref={fileTrigger}
                size="sm"
                iconOnly={refs.length === 0}
                className={refs.length > 0 ? "cc-chip co-tb-counted" : undefined}
                variant={fileOpen || refs.length > 0 ? "subtle" : "ghost"}
                icon={<IconFileText size={15} />}
                aria-label="引用项目文件"
                onClick={() => {
                  setFileOpen(!fileOpen);
                  setSessionMode("none");
                  setPick(false);
                  setSlashMode("none");
                }}
              >
                {refs.length > 0 ? <span className="co-tb-count">{refs.length}</span> : null}
              </Button>
            </Tooltip>

            <Tooltip content="快捷命令（/）">
              <Button
                ref={slashTrigger}
                size="sm"
                iconOnly
                variant={slashOpen ? "subtle" : "ghost"}
                icon={<IconTerminal size={15} />}
                aria-label="快捷命令"
                onClick={() => {
                  promptRef.current?.focus({ preventScroll: true });
                  setSlashMode(slashOpen ? "none" : "button");
                  setSlashQueryMatches(null);
                  setSlashIdx(0);
                  setPick(false);
                  setFileOpen(false);
                  setSessionMode("none");
                }}
              />
            </Tooltip>

            {(invalidTarget || (unknown.length > 0 && !pick && !sessionOpen)) && (
              <small className="co-clip co-error" aria-live="polite">
                {invalidTarget
                  ? "请先取消转交"
                  : draft.endsWith("@")
                    ? "请选择成员"
                    : "未加入 · @" + unknown[0]}
              </small>
            )}
          </div>

          <div className="composer-tools-right cc-tools-right co-tb-right">
            <ModelSwitcher
              room={room}
              disabled={running}
              focusAgent={focusAgent}
              onSettings={onSettings}
              onError={onError}
            />

            <Tooltip content={ringData.tip || "暂无上下文用量数据"}>
              <span className="co-ring-wrap" tabIndex={0} aria-label={"上下文占用：" + (ringData.tip || "未报告")}
                role={ringData.hasPct ? "meter" : "img"} aria-valuenow={ringData.hasPct ? ringData.pct : undefined}
                aria-valuemin={ringData.hasPct ? 0 : undefined} aria-valuemax={ringData.hasPct ? 100 : undefined}>
                <IconRingProgress
                  value={ringData.hasPct ? ringData.pct / 100 : 0}
                  size={22}
                  strokeWidth={2.4}
                  indicatorColor={ringColor}
                  loading={running && !ringData.hasPct}
                />
              </span>
            </Tooltip>

            <Tooltip
              content={
                sendButtonMode === "stop"
                  ? stopping ? "正在停止当前轮次" : "停止当前执行轮次"
                  : sendButtonMode === "queue"
                    ? "加入排队（当前轮结束后自动发送）· Enter"
                    : "发送 · Enter，换行 · Shift+Enter"
              }
            >
              <Button
                size="md"
                className={"cc-send is-" + sendButtonMode}
                variant="primary"
                iconOnly
                loading={submitting}
                aria-label={
                  sendButtonMode === "stop"
                    ? stopping ? "正在停止" : "停止执行"
                    : sendButtonMode === "queue"
                      ? "加入排队"
                      : "发送"
                }
                disabled={sendButtonMode === "stop" ? stopping : !canSubmit}
                icon={<IconSendStop mode={sendButtonMode} size={16} />}
                onClick={() =>
                  sendButtonMode === "stop"
                    ? void requestStop()
                    : onSend()
                }
              />
            </Tooltip>
          </div>
        </div>
      </div>
      <div className="cc-under">
        <WorkspaceChip projects={projects} currentId={room.project} locked branch={project?.worktree_branch ?? null}
          onSelect={() => { /* 会话的工作目录随项目锁定 */ }} />
        <small className="co-clip">
          {draft.length > 32000
            ? `${draft.length.toLocaleString()} / 40,000`
            : stopping
              ? "正在停止当前轮次，已排队消息会保留"
              : running
                ? "执行中：Enter 加入排队 · Shift+Enter 换行"
              : "Enter 发送 · Shift+Enter 换行"}
        </small>
      </div>
    </div>
  );
}
