import { mergeFailure, prepareMerge, type Preview } from "./MergeDialog.Check";
import { notify } from "../../store/toast";
import { isDirtyRefusal, removalIssue, removalNotice } from "../../../../frontend/src/core/worktreeReceipt";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, type ModelOut, type WorktreeRepoOut } from "../../api/client";
import { useChatStore } from "../../store/chat";
import { computeConflicts, applyHunks, type ConflictHunk, hasConflictMarkers, parseConflictMarkers, splitLines, type MergeDialogInput } from "./MergeDialog.shared";

function useMergeDialogResolution({
  open,
  worktree,
  direction = "to_main",
  onClose,
  onMerged,
}: MergeDialogInput) {
  const toMain = direction === "to_main";
  const [loading, setLoading] = useState(false);
  const [previewGeneration,setPreviewGeneration]=useState(0);
  const [preview,setPreview]=useState<Preview|null>(null);
  const [emptyConsent,setEmptyConsent]=useState(false);
  const [approvedEmpty,setApprovedEmpty]=useState<Set<string>>(()=>new Set());
  const sequence=useRef(0);
  // 同一帧可能触发多次确认，等待下一次 React 渲染再禁用按钮太晚。
  const pendingWrite = useRef(0);
  const alive=(id:number)=>id===sequence.current;
  const [aiBusy, setAiBusy] = useState(false);
  const [error, setError] = useState("");

  /** 单文件解决视图 */
  const [activePath, setActivePath] = useState<string | null>(null);
  const [blobs, setBlobs] = useState<{ base: string | null; ours: string | null; theirs: string | null } | null>(null);
  const [merged, setMerged] = useState("");
  const [hunkIndex, setHunkIndex] = useState(0);
  /** 已解决的最终内容：path → content（未解决的不写） */
  const [resolved, setResolved] = useState<Record<string, string>>({});
  const [confirmApply, setConfirmApply] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  /** 合并完成后的收尾二次确认：是否顺手删除当前工作树（不删则保留） */
  const [postMerge, setPostMerge] = useState(false);
  const [wtDeleting, setWtDeleting] = useState(false);
  const [postError, setPostError] = useState("");
  /** 工作树有未提交变更时，需用户二次确认才强制删除 */
  const [needForce, setNeedForce] = useState(false);
  /** 来源侧有未提交改动时的"先提交"确认 */
  const [confirmCommit, setConfirmCommit] = useState(false);
  const [committing, setCommitting] = useState(false);
  /** AI 合并使用的模型（可自选供应商的模型）；null=服务端默认 */
  const [modelId, setModelId] = useState<number | null>(null);
  const [models, setModels] = useState<ModelOut[]>([]);

  /* ── plan-20261019-git-multirepo：工作树组按仓库逐个合并 ──
   * repos 为工作树里的成员仓库；repo 是当前选中的成员（相对路径，"" = 整树/根成员）。
   * 只有多成员时才显示切换控件，单仓库与旧版行为完全一致。 */
  const [repos, setRepos] = useState<WorktreeRepoOut[]>([]);
  const [repo, setRepo] = useState("");
  const [repoOpen, setRepoOpen] = useState(false);
  const repoBtnRef = useRef<HTMLButtonElement | null>(null);
  /** 成员的选择键：工作树组里根成员的 rel 是空串，而接口把空串当作「未指定仓库」，
   *  多成员时必须用 "." 明确指向根成员（后端 _pick_member 支持该写法）。 */
  const memberKey = (rel: string): string => (repos.length > 1 && !rel ? "." : rel);
  /** AI 建议成功后的可见提示（声明在切换仓库之前，切换仓库时一并清空） */
  const [aiNotice, setAiNotice] = useState("");

  /** plan-20261019-git-multirepo：repoRel 显式传入（切换仓库时立刻用新值），
   *  否则用当前 state——避免切换后仍拿旧仓库去求预览。 */
  const loadPreview = async (repoRel?: string, afterCommit = false) => {
    if (!worktree) return;
    const targetRepo = repoRel ?? repo;
    const id=++sequence.current;
    setConfirmApply(false);
    setActivePath(null);setBlobs(null);
    setApprovedEmpty(new Set());setEmptyConsent(false);
    setResolved({});setPreview(null);setAiBusy(false);
    setLoading(true);
    setError("");
    try {
      const pv = await api.worktreeMergePreview(worktree.id, direction, targetRepo, true);
      if(!alive(id))return;
      if(!pv.ok||(pv.direction&&pv.direction!==direction))throw new Error("预览与当前合并方向不符，请重新检测。");
      setPreviewGeneration(id);setPreview(pv);
      // 可自动合并的文件直接预置为合并结果，用户只需处理冲突文件
      const auto: Record<string, string> = Object.create(null);
      for (const f of pv.files) {
        if (f.status !== "deleted" && f.has_auto_merge && f.merged != null) auto[f.path] = f.merged;
      }
      setResolved(auto);
      // 来源侧有未提交改动：提示用户先提交（确认后自动提交再继续）
      setConfirmCommit(Boolean(!afterCommit && pv.source_dirty && pv.preview_id?.trim()));
      if (afterCommit && pv.source_dirty) {
        setAiNotice("来源侧仍有未提交的改动。请在版本控制中核对，再决定是否继续合并。");
      }
    } catch (e) {
      if(alive(id)){setError(String(e));setPreview(null);}
    } finally { if(alive(id))setLoading(false); }
  };

  useEffect(() => {
    if (!open || !worktree) return;
    // 局部 const：异步回调里保留非空收窄
    const wt = worktree;
    setActivePath(null);
    setBlobs(null);
    setResolved({});
    setError("");
    setPreview(null);
    setNeedForce(false);
    pendingWrite.current = 0;
    setConfirmApply(false);setCommitting(false);setSubmitting(false);setWtDeleting(false);
    setAiNotice("");setAiBusy(false);
    setPostMerge(false);
    setPostError("");
    setConfirmCommit(false);
    setRepoOpen(false);
    setRepos([]);
    setRepo("");
    // 取仓库列表期间保持"正在检测差异"文案，避免多仓库打开瞬间内容区空白
    setLoading(true);
    let cancelled = false;
    void (async () => {
      // plan-20261019-git-multirepo：先取工作树里的成员仓库；多成员时逐个合并。
      // 取不到（旧后端 / 非 git 组）就回落整树单仓库行为，不打扰用户。
      let list: WorktreeRepoOut[] = [];
      try {
        list = await api.worktreeRepos(wt.id);
      } catch {
        list = [];
      }
      if (cancelled) return;
      // 单成员保持 repo=""，与既有整树合并完全一致；多成员默认第一个，
      // 根成员（rel 为空串）改写成 "."，否则后端会认为没有指定仓库。
      const initial = list.length > 1 ? (list[0].rel || ".") : "";
      setRepos(list);
      setRepo(initial);
      await loadPreview(initial);
    })();
    // 模型列表：供 AI 合并自选供应商模型
    api.listModels().then(list=>{if(!cancelled)setModels(list);}).catch(()=>{if(!cancelled)setModels([]);});
    return () => { cancelled = true; ++sequence.current; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, worktree?.id, direction]);

  /** 用户确认后自动提交来源侧的未提交改动，再继续合并 */
  const doCommitSource = async () => {
    if (!worktree||committing||!confirmCommit||pendingWrite.current) return;
    const id = ++sequence.current;
    pendingWrite.current = id;
    setCommitting(true);
    setError("");
    try {
      // plan-20261019-git-multirepo：只提交当前仓库成员，不能把其它成员一起提交
      const receipt = await api.worktreeCommit(worktree.id, toMain ? "worktree" : "main", undefined, repo);
      if(!alive(id))return;
      if (receipt?.ok !== true || typeof receipt.committed !== "boolean") throw new Error("未收到提交回执。");
      setConfirmCommit(false);
      setCommitting(false);
      notify.success(receipt.committed ? "已提交当前仓库的改动。" : "没有需要提交的改动。");
      await loadPreview(repo, true);
    } catch (e) {
      if (alive(id)) {
        setConfirmCommit(false);
        setPreview(null);
        setResolved({});
        setError("提交未确认。请在版本控制中核对后重新检测，不要重复提交。" +
          (e instanceof Error ? e.message : ""));
      }
    } finally {
      if (pendingWrite.current === id) pendingWrite.current = 0;
      if(alive(id))setCommitting(false);
    }
  };

  /** plan-20261019-git-multirepo：切换到另一个成员仓库。
   *  显式把新 rel 传给 loadPreview，避免闭包里读到旧 repo 求到旧预览。 */
  const switchRepo = (rel: string) => {
    setRepoOpen(false);
    if (rel === repo||committing||submitting||activePath||aiBusy||!repos.some(r=>memberKey(r.rel)===rel)) return;
    setRepo(rel);
    setActivePath(null);
    setBlobs(null);
    setResolved({});
    setPreview(null);
    setError("");
    setAiNotice("");
    void loadPreview(rel);
  };

  const openFile = async (path: string) => {
    const file=preview?.files.find(f=>f.path===path);
    if (!worktree||!file||file.binary||file.needs_manual||!["modified","added"].includes(file.status)) return;
    const id=++sequence.current;
    setLoading(true);
    setError("");
    try {
      const data = await api.worktreeMergeFile(worktree.id, path, direction, repo);
      if(!alive(id))return;
      if(data.ok!==true||data.path!==path||data.binary)throw new Error("文件状态已改变，请重新检测。");
      setBlobs({ base: data.base, ours: data.ours, theirs: data.theirs });
      setEmptyConsent(false);
      // 默认合并结果：优先用后端自动三方合并的内容（含冲突标记），否则用来源侧版本
      const auto = preview?.files.find((f) => f.path === path)?.merged;
      setMerged(Object.hasOwn(resolved,path)?resolved[path]:auto ?? data.theirs ?? data.ours ?? "");
      setActivePath(path);
      setHunkIndex(0);
    } catch (e) {
      if(alive(id))setError(String(e));
    } finally { if(alive(id))setLoading(false); }
  };

  const currentSessionId = useChatStore((s) => s.currentSessionId);
  const mergeProgress = useChatStore((s) => s.mergeProgress);
  const resetMergeProgress = useChatStore((s) => s.resetMergeProgress);

  const wasMarked=useMemo(()=>{
    const original=preview?.files.find(f=>f.path===activePath)?.merged;
    return !!original&&hasConflictMarkers(original);
  },[preview,activePath]);
  const marked=hasConflictMarkers(merged);
  const automatic=useMemo(()=>blobs&&!marked&&!wasMarked?
    computeConflicts(blobs.base,blobs.ours,blobs.theirs):[],[blobs,marked,wasMarked]);
  const conflicts=useMemo<ConflictHunk[]>(()=>{
    if(!blobs||!marked)return automatic;
    return parseConflictMarkers(merged).map(h=>({
      baseStart:h.startLine,baseEnd:h.endLine,oursLines:h.oursLines,theirsLines:h.theirsLines,
      _markerRange:[h.startLine,h.endLine] as [number,number],
    }));
  },[blobs,marked,merged,automatic]);
  useEffect(()=>{
    setHunkIndex(i=>Math.min(i,Math.max(0,conflicts.length-1)));
  },[conflicts.length]);

  /** 把当前合并结果保存为该文件的最终内容 */
  const needsConsent=activePath!=null&&merged===""&&!preview?.files.some(f=>
    f.path===activePath&&f.has_auto_merge&&f.merged==="");
  const canSave=!!activePath&&!aiBusy&&!hasConflictMarkers(merged)&&(!needsConsent||emptyConsent);
  const saveFile = () => {
    if (!activePath||!canSave) return;
    setApprovedEmpty(prev=>{
      const next=new Set(prev);
      if(needsConsent)next.add(activePath);else next.delete(activePath);
      return next;
    });
    setResolved((prev) => ({ ...prev, [activePath]: merged }));
    setActivePath(null);
    setBlobs(null);
  };

  const replaceBlocks=(blocks:ConflictHunk[],choice:"ours"|"theirs"|"both")=>{
    if(!blobs||aiBusy||!blocks.length)return;
    const next=applyHunks(merged,blobs,blocks,h=>choice==="ours"?h.oursLines:
      choice==="theirs"?h.theirsLines:h.oursLines.concat(h.theirsLines));
    if(next==null){
      setError("合并文本已修改，无法精确定位。已保留原文，请手动处理。");
      return;
    }
    setError("");
    setEmptyConsent(false);
    setMerged(next);
  };
  const acceptSide=(choice:"ours"|"theirs"|"both",at=hunkIndex)=>{
    if(conflicts[at])replaceBlocks([conflicts[at]],choice);
  };
  const acceptAllSide=(choice:"ours"|"theirs")=>replaceBlocks(conflicts,choice);

  /** 请求 AI 建议（针对当前冲突块）。
   *
   * plan-308-1542 修复（用户反馈"ai 建议点击了看不到"）：
   * 之前有两种"看不到"：① 未打开文件时直接 return，界面无任何反应；
   * ② 成功把建议写进中间栏后也无任何提示，用户不知道发生了什么。
   * 现在：未打开文件→提示如何操作；成功→绿色提示条（含模型名）。 */
  const askAi = async () => {
    if (!worktree) return;
    if (!activePath) {
      setError("请先在下方文件列表中点击「合并」打开一个文件，再请求 AI 建议");
      return;
    }
    const id=++sequence.current;
    setAiBusy(true);
    setError("");
    setAiNotice("");
    try {
      const hunk = conflicts[hunkIndex];
      const res = await api.worktreeMergeAi(worktree.id, activePath,
        hunk ? { ours: hunk.oursLines.join("\n"), theirs: hunk.theirsLines.join("\n") } : undefined,
        { direction, modelId, repo });
      if(!alive(id))return;
      if (res.ok && res.suggestion != null) {
        setEmptyConsent(false);
        if (hunk) {
          const suggestion=splitLines(res.suggestion);
          const next=blobs&&applyHunks(merged,blobs,[hunk],()=>suggestion);
          if(next==null){setError("定位已变化，无法插入建议，请手动核对。");return;}
          setMerged(next);
        } else {
          setMerged(res.suggestion);
        }
        // 可见反馈：告诉用户建议已插入到哪里（否则"点了没反应"）
        setAiNotice(`AI 建议已插入${hunk ? `第 ${hunkIndex + 1} 处冲突块` : "整个文件"}`
          + `${res.model ? `（模型 ${res.model}）` : ""}，确认无误后点「保存并标记已解决」`);
      } else {
        setError(res.error || "AI 未给出建议");
      }
    } catch (e) {
      if(alive(id))setError(String(e));
    } finally { if(alive(id))setAiBusy(false); }
  };

  /** plan-308-1542 需求3-A：一键 AI 智能合并（后端边执行边广播 merge.progress）。
   *
   * 取代原来"前端 for 循环逐个调 AI"——那样用户看不到任何过程。
   * 现在后端一次调用完成：git 判定 → 冲突文件走模型 → 广播进度 → 返回汇总报告。
   */
  const aiMergeAll = async () => {
    if (!worktree || !preview) return;
    const id=++sequence.current;
    setAiBusy(true);
    setError("");
    resetMergeProgress();
    try {
      const res = await api.worktreeMergeAiAll(worktree.id, {
        direction, modelId, sessionId: currentSessionId, repo,forApply:true,
      });
      // 后端返回的 resolved 是权威结果（含 git 自动合入 + AI 解决）
      if(!alive(id))return;
      if(!res.ok||!res.preview?.ok||(res.preview.direction&&res.preview.direction!==direction)){
        const message=(res as {error?:string}).error||"未收到可核对的新预览，请重新检测。";
        setPreview({...preview,preview_id:undefined,apply_disabled:message});
        return;
      }
      setResolved(res.resolved??{});
      setApprovedEmpty(new Set());
      setPreviewGeneration(id);setPreview(res.preview);
      const rep = res.report;
      if (rep && rep.failed > 0) {
        const failedPaths = rep.files.filter((f) => f.result === "failed").map((f) => f.path);
        setError(`以下文件 AI 未给出建议，请手动处理：\n${failedPaths.join("\n")}`);
      }
    } catch (e) {
      if(alive(id))setError(String(e));
    } finally { if(alive(id))setAiBusy(false); }
  };

  const pendingFiles = useMemo(
    () => (preview?.files ?? []).filter((f) => f.status !== "deleted"),
    [preview],
  );

  /** plan-308-1542 需求3-B：当前冲突块在"合并结果"里的行区间（用于三栏高亮）。 */
  const currentHunkRange = useMemo<[number, number] | null>(() => {
    const h = conflicts[hunkIndex];
    if (!h) return null;
    if (h._markerRange) return h._markerRange as [number, number];
    return [h.baseStart, h.baseEnd];
  }, [conflicts, hunkIndex]);

  /** 全部非删除文件是否都已有最终结果且不含未解决冲突标记。 */
  const checked=useMemo(()=>prepareMerge(preview,resolved,approvedEmpty),[preview,resolved,approvedEmpty]);
  const allResolved=checked.allowed;

  /** plan-308-1542 需求3-B：键盘快捷键跳转冲突点。
   *  F7 / Alt+↓ 下一处；Shift+F7 / Alt+↑ 上一处（与 IDEA 习惯对齐）。 */
  useEffect(() => {
    if (!open || !activePath) return;
    const onKey = (e: KeyboardEvent) => {
      const next = (e.key === "F7" && !e.shiftKey) || (e.altKey && e.key === "ArrowDown");
      const prev = (e.key === "F7" && e.shiftKey) || (e.altKey && e.key === "ArrowUp");
      if (!next && !prev) return;
      e.preventDefault();
      setHunkIndex((i) => (next
        ? Math.min(i + 1, Math.max(0, conflicts.length - 1))
        : Math.max(0, i - 1)));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, activePath, conflicts.length]);

  const applyMerge = async () => {
    if (!worktree||!preview||!confirmApply||!allResolved||loading||activePath||submitting||aiBusy||committing)return;
    if (pendingWrite.current) return;
    const id=++sequence.current;
    pendingWrite.current = id;
    setSubmitting(true);
    setError("");
    try {
      const reply=await api.worktreeMergeApply(worktree.id,checked.files,direction,repo,checked.token);
      if(!alive(id))return;
      if(reply.ok!==true)throw new Error("服务未确认合并结果，请重新核对。");
      setConfirmApply(false);
      if (toMain) {
        // 合并已写入主工作区：不直接关闭，改为二次确认是否删除当前工作树
        setPostError("");
        setPostMerge(true);
      } else {
        // 反向（主工作区 → 工作树）：无需删除工作树，直接收尾
        onMerged();
      }
    } catch (e) {
      if(alive(id)){
        const reason=mergeFailure(e);
        // 回执不确定时注销该批，不把一次请求失败当作「未写入」。
        setPreview({...preview,preview_id:undefined,apply_disabled:reason});
      }
    } finally {
      if (pendingWrite.current === id) pendingWrite.current = 0;
      if(alive(id)){setSubmitting(false);setConfirmApply(false);}
    }
  };

  /** 合并后收尾：删除工作树（含本地分支）。
   *  先按普通删除；若因未提交变更被拒，则提示用户确认后再强制删除（不静默丢弃改动）。 */
  const finishAndDelete = async (force = false) => {
    if (!worktree||wtDeleting||!postMerge||force!==needForce||pendingWrite.current||(!force&&postError)) return;
    const id=++sequence.current;
    pendingWrite.current = id;
    setWtDeleting(true);
    setPostError("");
    try {
      const receipt = await api.deleteWorktreeProject(worktree.id, force);
      if(!alive(id))return;
      notify.success(removalNotice(receipt, worktree.name));
      setPostMerge(false);
      onMerged();
    } catch (e) {
      // 未提交变更时后端会拒绝：引导用户确认强制删除
      if(!alive(id))return;
      setNeedForce(!force && isDirtyRefusal(e));
      setPostError(removalIssue(e) || String(e));
    } finally {
      if (pendingWrite.current === id) pendingWrite.current = 0;
      if(alive(id))setWtDeleting(false);
    }
  };

  /** 合并后收尾：保留工作树，仅关闭对话框 */
  const finishKeep = () => {
    setPostMerge(false);
    setNeedForce(false);
    onMerged();
  };

  const statusLabel: Record<string, string> = {
    added: "新增", modified: "修改", deleted: "删除", renamed: "重命名", copied: "复制",
  };
  const srcName = toMain ? `工作树「${worktree?.name ?? ""}」` : `主工作区`;
  const dstName = toMain ? `主工作区` : `工作树「${worktree?.name ?? ""}」`;
  /** plan-20261019-git-multirepo：当前选中的成员仓库（根成员的选择键为 "."） */
  const currentRepo = repos.find((r) => memberKey(r.rel) === repo) ?? repos[0] ?? null;
  return {
    open, worktree, onClose, toMain, loading, preview, aiBusy, error, activePath, setActivePath, blobs, setBlobs,
    previewGeneration,merged, setMerged, hunkIndex, setHunkIndex, resolved, confirmApply, setConfirmApply, submitting, postMerge,
    wtDeleting, postError, needForce, confirmCommit, setConfirmCommit, committing, modelId, setModelId, models,
    repos, repo, repoOpen, setRepoOpen, repoBtnRef, memberKey, aiNotice, loadPreview, doCommitSource, switchRepo,
    openFile, mergeProgress, conflicts, saveFile, acceptSide, acceptAllSide, askAi, aiMergeAll, pendingFiles,
    currentHunkRange, allResolved, applyMerge, finishAndDelete, finishKeep, statusLabel, srcName, dstName,
    currentRepo,checked,canSave,needsConsent,emptyConsent,setEmptyConsent,
  } as const;
}

export { useMergeDialogResolution };
