import { useEffect, useMemo, useState } from "react";
import { notify } from "../../store/toast";
import { type MarkdownResourceHost } from "../ui";
import {
    buildRoomMarkdownExport, names, titleOf, type Agent, type CollabMode, type Job, type Member, type QueuedRound,
    type Round, type SlashAction,
  } from "./model";
import type { PreviewRequest } from "./operations";
import { ReadingPosition, type ReadingSpot } from "../panel/ReadingPosition";
import { RightWorkbench } from "./RightWorkbench";
import { botApi, useBot } from "./store";
import { EMPTY_RESOURCES, replayRecipients, resourceIssue, resourcesFor } from "./inputResources";
import { type Props, useRowAction } from "./Conversation.shared";
import { useConversationTimeline } from "./Conversation.Timeline";
import { acceptedFlush, acceptedQueue, acceptedRemoval, queueSnapshot, reserveRoomWrite, sentRound } from "./queueReceipt";
import { editReason, restoreQueueDraft } from "./queueDraft";

function useConversationActions(viewProps: Props) {
  const fromTimeline = useConversationTimeline(viewProps);
  const {
    room, onSettings, id, members, project, draft, setDraft, quote, setQuote, refs, setRefs, mode, rows, setQueue, queueVersion, queue, syncLatest,
    last, ready, more, earlier, append, setError, submitting, setSubmitting, setAdd, inspect, wbTab, setWbTab,
    previewSequence, previewRequest, setPreviewRequest, expanded, setExpanded, narrow, details, setDetails,
    setConfirmReset, resetting, setResetting, setSwitchModal, prompt, sticky, panel, single, running, targets,
    unknown, body, invalidTarget, latestByAgent, locate, openRolesEditor,
  } = fromTimeline;

  function assign(agent?: Agent, text?: string, restored?: Round["resources"], original?: Agent[]) {
    let route = agent && !single ? "@" + names[agent] + " " : "";
    if (text !== undefined) {
      const addressed = replayRecipients(agent ? [agent] : original ?? [], members.map((m) => m.agent));
      if (!addressed) return setError("原接收成员已离开，无法重新填入该任务。请先添加原成员。");
      const current = useBot.getState().resources[id] ?? EMPTY_RESOURCES;
      if (current.pending || current.failures.length) return setError("请先完成附件上传或移除失败项");
      route = addressed.map((a) => "@" + names[a] + " ").join("");
      const previous = resourcesFor(restored, agent);
      setRefs(previous?.project_refs ?? []);
      useBot.getState().updateResources(id, (current) => ({
        ...current,
        attachments: previous?.attachments ?? [],
        extensions: previous?.extensions ?? [],
        session_refs: previous?.session_refs ?? [],
      }));
    }
    const input = text ?? body.replace(/@$/, "").trimStart();
    setDraft(route + input);
    setQuote(null);
    setDetails(false);
    inspect(null);
    setError("");
    window.setTimeout(() => prompt.current?.focus(), 50);
  }

  function forward(job: Job, target: Agent) {
    assign(target);
    setQuote({ source: job.agent, target, text: job.text });
  }

  function openFilePreview(path: string, context?: Omit<PreviewRequest, "id" | "path">) {
    setPreviewRequest({ mode: "content", ...context, path, id: ++previewSequence.current });
    setWbTab("files");
    if (narrow) setDetails(true);
    else if (!expanded) {
      setExpanded(true);
      localStorage.setItem("cc.collaboration.panel", "true");
    }
  }

  function attachFile(path: string) {
    const name = path.split(/[\\/]/).pop() || path;
    if (!refs.some((r) => r.path === path)) {
      setRefs([...refs, { path, name }]);
    }
    notify.info(`已引用 ${name}`);
    prompt.current?.focus();
  }

  async function handleModeChange(nextMode: CollabMode) {
    useBot.getState().setRoomMode(id, nextMode);
    if (!running && room.default_mode !== nextMode) {
      try {
        const updated = await botApi.edit(id, { default_mode: nextMode });
        useBot.getState().patchLocalRoom(updated);
      } catch {
        /* 仅保留本地选择 */
      }
    }
  }

  // 已有更新的实时快照时不回写旧的 HTTP 全量列表；再读取一次确认最终队列。
  function publishQueue(items: QueuedRound[], revision: number) {
    if (revision === queueVersion.current) setQueue(items);
    else void syncLatest();
  }

  async function submitMessage(
    enqueue: boolean, messageText: string, targetAgents: Agent[], sendMode: CollabMode, resources?: Round["resources"],
  ) {
    if (submitting || (!enqueue && running)) return;
    if (messageText.length > 40000) {
      setError("消息超过 4 万字，请精简后发送");
      return;
    }
    const release = reserveRoomWrite(id, enqueue ? "queue" : "send", setError);
    if (!release) return;
    const revision = queueVersion.current;
    setSubmitting(true);
    setError("");
    try {
      let row: Round | undefined;
      if (enqueue) {
        const res = await botApi.queue(id, messageText, targetAgents, sendMode, resources);
        if (!acceptedQueue(res, messageText, targetAgents)) {
          setError("没有确认排队结果，草稿已保留。请先核对队列和最新消息。");
          return;
        }
        publishQueue(res.queue, revision);
        if (!res.queued) row = res.round;
      } else {
        row = await botApi.send(id, messageText, targetAgents, sendMode, resources);
        if (!sentRound(row, messageText)) {
          setError("没有确认发送结果，草稿已保留。请先核对最新消息。");
          return;
        }
      }
      if (row) {
        sticky.stick();
        append(row);
      }
      void useBot.getState().reload();
      return true;
    } catch (e) {
      setError(String(e));
    } finally {
      release();
      setSubmitting(false);
    }
  }

  async function send() {
    if (!ready || submitting || unknown.length || invalidTarget) return;
    const resources = useBot.getState().resources[id] ?? EMPTY_RESOURCES;
    const to = quote ? [quote.target] : targets.length ? targets : members.map((m) => m.agent);
    const issue = resourceIssue(resources, to, refs);
    if (issue) return setError(issue);
    const baseText =
      body.trim() ||
      (refs.length || resources.attachments.length || resources.session_refs?.length
        ? "请结合所引用的文件与会话上下文处理任务。"
        : "");
    if (!baseText && !quote) return;
    const message = quote
      ? (baseText || "请核对并继续处理。") + "\n\n转交自 " + names[quote.source] + " 的回复\n" + quote.text
      : baseText;
    const ok = await submitMessage(running, message, to, mode, { ...resources, project_refs: refs });
    if (!ok) return;
    // 提交期间追加的附件、扩展、会话引用和草稿必须留给下一轮，失败则完整保留。
    useBot.getState().updateResources(id, (current) => ({
      ...current,
      attachments: current.attachments.filter((f) => !resources.attachments.includes(f)),
      extensions: current.extensions.filter((ext) => !resources.extensions.includes(ext)),
      session_refs: (current.session_refs ?? []).filter(
        (s) => !(resources.session_refs ?? []).some((x) => x.kind === s.kind && x.id === s.id),
      ),
      failures: current.failures.filter((error) => !resources.failures.includes(error)),
    }));
    if (useBot.getState().drafts[id] === draft) setDraft("");
    if (useBot.getState().quotes[id] === quote) setQuote(null);
    if (refs.length) setRefs((useBot.getState().refs[id] ?? []).filter((f) => !refs.includes(f)));
  }

  async function flushQueued(itemId: string) {
    const item = queue.find(row => row.id === itemId);
    if (!item || item.flushing) return;
    const release = reserveRoomWrite(id, "flush:" + itemId, setError);
    if (!release) return;
    const revision = queueVersion.current;
    setError("");
    try {
      const res = await botApi.flushQueued(id, itemId);
      if (!acceptedFlush(res, item)) return setError("未确认插队结果，请先核对队列和最新消息。");
      publishQueue(res.queue, revision);
      if (res.started && res.round) {
        sticky.stick();
        append(res.round);
      }
      void useBot.getState().reload();
    } catch (e) {
      setError(String(e));
    } finally {
      release();
    }
  }

  async function removeQueued(itemId: string, editing?: QueuedRound) {
    const release = reserveRoomWrite(id, (editing ? "edit:" : "remove:") + itemId, setError);
    if (!release) return;
    const revision = queueVersion.current;
    setError("");
    try {
      const res = await botApi.removeQueued(id, itemId);
      if (!acceptedRemoval(res, itemId)) {
        if (res?.removed === false && queueSnapshot(res.queue)) publishQueue(res.queue, revision);
        return setError("未确认移出队列，原消息可能已发送。请核对后再操作。");
      }
      publishQueue(res.queue, revision);
      if (editing && restoreQueueDraft(room, editing, true) && useBot.getState().id === id) {
        window.setTimeout(() => prompt.current?.focus(), 50);
      }
      void useBot.getState().reload();
    } catch (e) {
      setError(String(e));
    } finally {
      release();
    }
  }

  function editQueued(item: QueuedRound) {
    const state = useBot.getState();
    if (state.queueEdits[id]) return setError("请先恢复或放弃上一次移出的排队草稿。");
    const reason = editReason(state, room, item);
    if (reason) return setError(reason);
    return removeQueued(item.id, item);
  }

  function retryAgent(agent: Agent, promptText: string, resources?: Round["resources"]) {
    void submitMessage(false, promptText, [agent], "relay", resourcesFor(resources, agent));
  }

  const assignRow = useRowAction(assign);
  const retryRow = useRowAction(retryAgent);
  const forwardRow = useRowAction(forward);
  const locateRow = useRowAction(locate);
  const openRowFile = useRowAction(openFilePreview);
  const markdownHost = useMemo<MarkdownResourceHost>(() => ({
    mode: "collaboration",
    projectId: room.project,
    sessionId: null,
    roomId: room.id,
    roundId: null,
    root: project?.path ?? "",
    openFile: (filePath, line) => openRowFile(filePath, { mode: "content", line }),
    openResource: (resource, options) => openRowFile(
      options?.title || ("path" in resource ? resource.path : "filename" in resource ? resource.filename : "附件"),
      { mode: "content", resource, title: options?.title, line: options?.line },
    ),
  }), [room.project, room.id, project?.path, openRowFile]);

  function exportMarkdown() {
    const md = buildRoomMarkdownExport(room, project?.name ?? "", rows);
    const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${titleOf(room).replace(/[\\/:*?"<>|]/g, "_")}.md`;
    a.click();
    URL.revokeObjectURL(url);
    notify.success("已导出 Markdown 协作记录");
  }

  async function resetContexts() {
    if (running || resetting) return;
    setResetting(true);
    try {
      const updated = await botApi.edit(id, { reset_contexts: ["*"] });
      useBot.getState().patchLocalRoom(updated);
      setConfirmReset(false);
      notify.success("已重置全员上下文");
    } catch (e) {
      setError(String(e));
      setConfirmReset(false);
    } finally {
      setResetting(false);
    }
  }

  function handleSlash(cmd: SlashAction) {
    const suffix = /^\/[a-z]*$/i.test(draft) ? "" : draft;
    if (cmd === "orchestrated") {
      void handleModeChange("orchestrated");
      notify.info("已切换为规划编排模式");
    } else if (cmd === "relay") {
      void handleModeChange("relay");
      notify.info("已切换为顺序接力模式");
    } else if (cmd === "parallel") {
      void handleModeChange("parallel");
      notify.info("已切换为并行对照模式");
    } else if (cmd === "compare") {
      void handleModeChange("parallel");
      setDraft("请分别从架构设计、实现复杂度与风险角度给出方案对比：" + suffix);
    } else if (cmd === "review") {
      void handleModeChange("relay");
      setDraft("请先完成代码改动与自测，再由下一位成员逐项审查边界条件与回归风险：" + suffix);
    } else if (cmd === "export") {
      exportMarkdown();
    } else if (cmd === "reset") {
      if (running) {
        setError("本轮执行中，请结束后再重置上下文");
        return;
      }
      setConfirmReset(true);
    } else if (cmd === "model") {
      setWbTab("overview");
      if (narrow) setDetails(true);
      else if (!expanded) {
        setExpanded(true);
        localStorage.setItem("cc.collaboration.panel", "true");
      }
    }
  }

  async function solo(m: Member) {
    setError("");
    try {
      const next = await botApi.create(room.project, [{ agent: m.agent, model: m.model, effort: m.effort }]);
      await useBot.getState().reload();
      useBot.getState().go(next.id, next.project);
    } catch (e) {
      setError(String(e));
    }
  }

  // 当前 Conversation 以房间 id 为 key；保住打开的文件弹层，不跨房间共享。
  const [wideFiles, setWideFiles] = useState(false);
  const keepFiles = wideFiles && wbTab === "files";
  useEffect(() => {
    if (wbTab !== "files") setWideFiles(false);
  }, [wbTab]);
  // 新的显式选择即使同名也重新定位；单个位置只跟随当前房间和本次打开。
  const spot = useMemo<ReadingSpot | null>(() => previewRequest
    ? { roomId: id, projectId: room.project, path: previewRequest.path } : null, [id, room.project, previewRequest]);
  const workbenchNode = (
    <ReadingPosition.Provider value={spot}>
    <RightWorkbench
      key={room.id}
      room={room}
      rows={rows}
      last={last}
      latestByAgent={latestByAgent}
      more={more}
      running={running}
      visible={panel || details || keepFiles}
      wideFiles={keepFiles}
      setWideFiles={setWideFiles}
      tab={wbTab}
      onTabChange={setWbTab}
      previewRequest={previewRequest}
      onSelectFile={(path, context) => setPreviewRequest(path
        ? { mode: "content", ...context, path, id: ++previewSequence.current }
        : undefined)}
      onAttachFile={attachFile}
      onAddMember={() => {
        setDetails(false);
        setAdd(true);
      }}
      onAssign={(a) => assign(a)}
      onInspect={(a) => {
        setDetails(false);
        inspect(a);
      }}
      onSwitchAccount={(provider) => setSwitchModal({ agent: provider, roundId: last?.id })}
      onEditRoles={openRolesEditor}
      onSolo={(m) => void solo(m)}
      onLocate={locate}
      onEarlier={() => void earlier()}
      onExport={exportMarkdown}
      onSettings={onSettings}
      onError={setError}
    />
    </ReadingPosition.Provider>
  );
  return {
    fromTimeline, assign, handleModeChange, send, flushQueued, removeQueued, editQueued, assignRow, retryRow,
    forwardRow, locateRow, openRowFile, markdownHost, exportMarkdown, resetContexts, handleSlash, solo,
    workbenchNode, keepFiles,
  } as const;
}

export { useConversationActions };
