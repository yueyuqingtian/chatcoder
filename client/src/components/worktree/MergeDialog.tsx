import { oldWorkspace } from "../../plugins/WorkspaceDialogProject";
import { MergeActions, MergeChanges, MergeControls } from "../../plugins/WorkspaceDialogMerge";
/** MergeDialog —— 工作树合并到主工作区的三栏冲突解决（plan-282-1441 #5）。
 *
 * 两层级（对齐 IDEA 的合并体验）：
 *  1) 差异文件列表：状态图标 + 路径，逐文件进入解决；顶部提供「全部采用主工作区/工作树」与
 *     「一键 AI 智能合并」（对所有冲突文件依次求建议）；
 *  2) 三栏解决：左=工作树(theirs)、中=合并结果（可编辑）、右=主工作区(ours)；
 *     冲突块可「接受左侧 / 接受右侧 / 都保留」，可上下跳转，可请求 AI 建议插入中间栏，
 *     也支持直接手动编辑/粘贴。全部解决后提交合并。
 *
 * 冲突块识别：对本文件三个版本做行级 diff，取"两侧都相对 base 有改动且改动不同"的行区间。
 * 这里用轻量实现（LCS 行 diff），不引入额外依赖。
 */
import { sortModelsByProvider } from "../../utils/modelOrder";
import { Dialog } from "../ui/Dialog";
import { Popover, Tooltip } from "../ui";
import { ConfirmDialog } from "../ConfirmDialog";
import { IconCheck, IconChevronDown, IconChevronUp, IconFileText, IconLayers, IconRefresh, IconWand } from "../icons";
import { memo } from "react";
import { NumberedPre as SourceLines, hasConflictMarkers, type MergeDialogInput } from "./MergeDialog.shared";
import { BatchReview } from "./MergeDialog.BatchReview";
import { useMergeDialogResolution } from "./MergeDialog.Resolution";

// 中间栏逐字编辑时不重建左右两列数千行的只读视图。
const NumberedPre=memo(SourceLines,(a,b)=>a.text===b.text&&
  a.highlight?.[0]===b.highlight?.[0]&&a.highlight?.[1]===b.highlight?.[1]);

export function MergeDialog(viewProps: MergeDialogInput) {
  const fromResolution = useMergeDialogResolution(viewProps);
  const {
    open, worktree, onClose, toMain, loading, preview, aiBusy, error, activePath, setActivePath, blobs, setBlobs,
    previewGeneration,merged, setMerged, hunkIndex, setHunkIndex, resolved, confirmApply, setConfirmApply, submitting, postMerge,
    wtDeleting, postError, needForce, confirmCommit, setConfirmCommit, committing, modelId, setModelId, models,
    repos, repo, repoOpen, setRepoOpen, repoBtnRef, memberKey, aiNotice, loadPreview, doCommitSource, switchRepo,
    openFile, mergeProgress, conflicts, saveFile, acceptSide, acceptAllSide, askAi, aiMergeAll, pendingFiles,
    currentHunkRange, allResolved, applyMerge, finishAndDelete, finishKeep, statusLabel, srcName, dstName,
    currentRepo,checked,canSave,needsConsent,emptyConsent,setEmptyConsent,
  } = fromResolution;

  const busy=aiBusy||committing||submitting;
  const lockSubmit=busy||loading||!!activePath||!allResolved;
  return (
    <>
      <Dialog
        open={open && !postMerge && !confirmCommit}
        onClose={onClose}
        width={1080}
        className="wb-merge"
        title={`合并${srcName}的改动到${dstName}`}
        subtitle={preview
          ? `分支 ${toMain ? preview.branch : preview.base_branch} → ${toMain ? preview.base_branch : preview.branch}`
          : undefined}
        actions={models.length > 0 ? (
          <select
            className="merge-model-select"
            aria-label="AI 智能合并使用的模型（可自选供应商）"
            value={modelId ?? ""}
            onChange={(e) => setModelId(e.target.value ? Number(e.target.value) : null)}
          >
            <option value="">AI 模型：服务端默认</option>
            {/* plan-89-386: 与全局模型选择器同序（设置页供应商顺序） */}
            {sortModelsByProvider(models.filter((m) => m.is_active)).map((m) => (
              <option key={m.id} value={m.id}>
                {m.provider_name ? `${m.provider_name}/${m.name}` : m.name}
              </option>
            ))}
          </select>
        ) : undefined}
        footer={!oldWorkspace()?<MergeActions busy={busy} loading={loading} ai={aiBusy}
          hasPreview={!!preview} blocked={lockSubmit} active={!!activePath} done={checked.done}
          count={pendingFiles.length} close={onClose} repeat={()=>void loadPreview()}
          suggest={()=>void aiMergeAll()} review={()=>setConfirmApply(true)}/> : <>
            <button className="btn btn-ghost btn-sm" onClick={onClose}>取消</button>
            <button className="btn btn-ghost btn-sm" onClick={() => void loadPreview()} disabled={busy||loading||!!activePath}>
              <IconRefresh size={13} /> 重新检测
            </button>
            <button className="btn btn-ghost btn-sm" onClick={() => void aiMergeAll()} disabled={busy||loading||!preview||!!activePath}>
              <IconWand size={13} /> {aiBusy ? "AI 合并中…" : "一键 AI 智能合并"}
            </button>
            <button className="btn btn-primary btn-sm"
              onClick={() => setConfirmApply(true)}
              disabled={lockSubmit}>
              提交合并{pendingFiles.length > 0 ? `（已解决 ${Object.keys(resolved).length}/${pendingFiles.length}）` : ""}
            </button>
          </>
        }
      >
        {/* plan-20261019-git-multirepo：工作树含多个仓库时逐仓库合并；
            单仓库/加载失败不显示此行，界面与旧版一致。文件列表与三栏工作台都可见。 */}
        {repos.length > 1 && currentRepo && (
          <div className="merge-scope">
            <span className="merge-scope-label">仓库</span>
            <div className="merge-scope-wrap">
              <button
                ref={repoBtnRef} disabled={busy||!!activePath}
                type="button"
                className={`merge-scope-btn${repoOpen ? " is-open" : ""}`}
                aria-haspopup="menu"
                aria-expanded={repoOpen}
                onClick={() => setRepoOpen((v) => !v)}
              >
                <IconLayers size={13} />
                <span className="merge-scope-name">{currentRepo.name}</span>
                {currentRepo.branch && <span className="merge-scope-branch">{currentRepo.branch}</span>}
                <IconChevronDown size={11} />
              </button>
              <Popover
                open={repoOpen}
                onClose={() => setRepoOpen(false)}
                placement="bottom-start"
                className="merge-scope-pop"
                ignoreRefs={[repoBtnRef]}
                role="menu"
                aria-label="选择要合并的仓库"
              >
                <div className="merge-scope-list">
                  {repos.map((r) => {
                    const statusUnavailable = Boolean((r as { status_unavailable?: boolean }).status_unavailable);
                    return (
                      <button
                        key={r.rel || "root"}
                        type="button"
                        role="menuitemradio"
                        aria-checked={memberKey(r.rel) === repo}
                        className={`merge-scope-item${memberKey(r.rel) === repo ? " is-current" : ""}`}
                        onClick={() => switchRepo(memberKey(r.rel))}
                      >
                        <span className="merge-scope-main">
                          <span className="merge-scope-item-name">{r.name}</span>
                          {/* 相对路径与名称相同时不重复显示 */}
                          {(r.rel && r.rel !== r.name) && (
                            <span className="merge-scope-item-path">{r.rel}</span>
                          )}
                        </span>
                        <span className="merge-scope-item-side">
                          {(r.branch || statusUnavailable) && (
                            <span className="merge-scope-item-branch">{r.branch || "分支无法核对"}</span>
                          )}
                          <span className={`merge-scope-item-dirty${!statusUnavailable && !r.dirty ? " is-clean" : ""}`}>
                            {statusUnavailable ? "无法核对状态" : r.dirty ? "有未提交改动" : "无未提交改动"}
                          </span>
                        </span>
                        {memberKey(r.rel) === repo && <IconCheck size={13} />}
                      </button>
                    );
                  })}
                </div>
              </Popover>
            </div>
            <span className="merge-scope-hint">
              工作树包含多个仓库，一次合并一个仓库：切换后处理该仓库的差异，全部合并完成再删除工作树。
            </span>
          </div>
        )}
        {error && <div className="merge-error merge-error-block">{error}</div>}
        {/* plan-308-1542 修复：AI 建议成功后的可见反馈（此前点了没有任何提示） */}
        {aiNotice && <div className="merge-ai-notice">{aiNotice}</div>}

        {/* 第二层：三栏冲突解决 */}
        {activePath && blobs ? (
          <div className="merge-workbench">
            {!oldWorkspace()?<MergeControls path={activePath} busy={busy} count={conflicts.length} toMain={toMain}
              index={hunkIndex} markers={hasConflictMarkers(merged)} back={()=>{setActivePath(null);setBlobs(null);}}
              step={n=>setHunkIndex(i=>Math.max(0,Math.min(conflicts.length-1,i+n)))} ask={()=>void askAi()}
              resolve={side=>acceptSide(side)} every={side=>acceptAllSide(side)}/> : <>
            <div className="merge-workbench-head">
              <button className="btn btn-ghost btn-xs" onClick={() => { setActivePath(null); setBlobs(null); }}>
                ← 返回文件列表
              </button>
              <span className="merge-workbench-path">{activePath}</span>
              {conflicts.length > 0 && (
                <span className="merge-hunk-nav">
                  冲突 {hunkIndex + 1}/{conflicts.length}
                  <button className="merge-icon-btn" disabled={hunkIndex <= 0}
                    onClick={() => setHunkIndex((i) => Math.max(0, i - 1))} title="上一处冲突">
                    <IconChevronUp size={12} />
                  </button>
                  <button className="merge-icon-btn" disabled={hunkIndex >= conflicts.length - 1}
                    onClick={() => setHunkIndex((i) => Math.min(conflicts.length - 1, i + 1))} title="下一处冲突">
                    <IconChevronDown size={12} />
                  </button>
                </span>
              )}
              <button className="btn btn-ghost btn-xs" onClick={() => void askAi()} disabled={aiBusy}>
                <IconWand size={12} /> {aiBusy ? "生成中…" : "AI 建议"}
              </button>
            </div>

            {conflicts.length > 0 && (
              <div className="merge-hunk-actions">
                <span>当前冲突块：</span>
                <button className="btn btn-ghost btn-xs" onClick={() => acceptSide("theirs")}>接受左侧（{toMain ? "工作树" : "主工作区"}）</button>
                <button className="btn btn-ghost btn-xs" onClick={() => acceptSide("ours")}>接受右侧（{toMain ? "主工作区" : "工作树"}）</button>
                <button className="btn btn-ghost btn-xs" onClick={() => acceptSide("both")}>两者都保留</button>
                <span className="merge-hunk-sep" />
                {/* plan-308-1542 需求3-B：全部采用（当前文件全部冲突块） */}
                <button className="btn btn-ghost btn-xs" onClick={() => acceptAllSide("theirs")}>全部采用左侧</button>
                <button className="btn btn-ghost btn-xs" onClick={() => acceptAllSide("ours")}>全部采用右侧</button>
                {!hasConflictMarkers(merged) && (
                  <span className="merge-file-resolved-tag">本文件冲突已全部解决</span>
                )}
              </div>
            )}

            </>}

            {/* plan-308-1542 需求3-B：三栏带行号 + 冲突行高亮（与 git 标记行区间对齐） */}
            <div className="merge-columns merge-columns-numbered">
              <div className="merge-col">
                <div className="merge-col-head">{toMain ? "工作树（来源）" : "主工作区（来源）"}</div>
                <NumberedPre text={blobs.theirs} highlight={currentHunkRange} />
              </div>
              <div className="merge-col merge-col-center">
                <div className="merge-col-head">合并结果（可编辑）</div>
                <textarea
                  className="merge-editor"
                  value={merged}
                  aria-label="合并结果" readOnly={busy}
                  onChange={(e) => {setEmptyConsent(false);setMerged(e.target.value);}}
                  spellCheck={false}
                />
              </div>
              <div className="merge-col">
                <div className="merge-col-head">{toMain ? "主工作区（目标）" : "工作树（目标）"}</div>
                <NumberedPre text={blobs.ours} highlight={currentHunkRange} />
              </div>
            </div>

            <div className="merge-workbench-foot">
              {needsConsent && <label className="wb-merge-empty">
                <input type="checkbox" checked={emptyConsent} onChange={e=>setEmptyConsent(e.target.checked)}/>
                确认将本文件内容清空
              </label>}
              <button className="btn btn-primary btn-xs" disabled={!canSave} onClick={saveFile}>
                <IconCheck size={12} /> 保存并标记已解决
              </button>
            </div>
          </div>
        ) : !oldWorkspace() ? (
          <MergeChanges key={repo+":"+previewGeneration} src={srcName} dst={dstName} loading={loading}
            ready={!!preview} busy={busy} allResolved={allResolved} fallback={preview?.engine==="fallback"}
            failure={checked.reason} open={path=>void openFile(path)}
            files={(preview?.files??[]).map(f=>{
              const blocked=checked.reasons.has(f.path);
              const editable=!f.binary&&!f.needs_manual&&(f.status==="added"||f.status==="modified");
              return {
                path:f.path,status:f.status,label:statusLabel[f.status]??f.status,blocked,editable,
                kind:f.binary?"二进制":f.status==="deleted"?"将删除":!editable?"外部处理":
                  blocked?"待处理":f.conflict?"已核对":"可自动合并",
                note:f.reason||"",resolved:Object.hasOwn(resolved,f.path)&&!blocked,manual:!!f.needs_manual,
              };
            })}/>
        ) : (
          /* 第一层：差异文件列表 */
          <div className="merge-filelist">
            {loading && <div className="navpage-empty">正在检测差异…</div>}
            {checked.reason&&<div role="status" className="merge-error">{checked.reason}</div>}
            {!loading && preview && preview.files.length === 0 && (
              <div className="navpage-empty">
                {srcName}与{dstName}没有差异，无需合并。
              </div>
            )}
            {!loading && preview && preview.files.length > 0 && (
              <div className="merge-filelist-hint">
                {preview.engine === "fallback" && (
                  <span className="merge-engine-warn">（当前 git 版本不支持内存合并，已降级为兼容模式）</span>
                )}
                共 {preview.files.length} 个文件，
                {preview.has_conflict
                  ? `其中 ${preview.files.filter((f) => f.conflict).length} 个存在冲突（需处理或 AI 合并）`
                  : "全部可自动合并"}
                。已自动合并的文件可直接提交，冲突文件请逐个处理。
              </div>
            )}
            {/* plan-308-1542 需求3-A/3-B：全部冲突已解决提示 */}
            {!loading && allResolved && pendingFiles.length > 0 && (
              <div className="merge-all-resolved">
                <IconCheck size={13} /> 全部冲突已解决，可提交合并
              </div>
            )}
            {!loading && preview?.files.map((f) => (
              <div className="merge-file-row" key={f.path}>
                <span className={`merge-file-status ${f.status}`}>{statusLabel[f.status] ?? f.status}</span>
                <IconFileText size={13} />
                <Tooltip content={f.path}><span className="merge-file-path">{f.path}</span></Tooltip>
                {f.binary ? <Tooltip content={f.reason || "二进制文件"}><span className="merge-file-binary">二进制</span></Tooltip>
                  : f.conflict ? <span className="merge-file-conflict">冲突</span>
                    : <Tooltip content={f.change_side === "theirs" ? "仅来源侧改动，已由 git 自动采用" : ""}><span className="merge-file-auto">可自动合并</span></Tooltip>}
                {resolved[f.path] != null && <span className="merge-file-done">已解决</span>}
                {f.status !== "deleted" && f.needs_manual && (
                  <span className="merge-file-manual">需人工选侧</span>
                )}
                {f.status !== "deleted" && (
                  <button className="btn btn-ghost btn-xs" disabled={busy||f.binary||f.needs_manual||f.status==="renamed"||f.status==="copied"} onClick={() => void openFile(f.path)}>
                    合并
                  </button>
                )}
              </div>
            ))}
          </div>
        )}

        {/* plan-308-1542 需求3-A：AI 自动合并进度面板（像消息流一样实时追加）
            + 完成后的汇总报告卡。仅在有一轮进度时显示。 */}
        {mergeProgress && (mergeProgress.lines.length > 0 || mergeProgress.report) && (
          <div className="merge-progress">
            <div className="merge-progress-head">
              <span>AI 合并进度</span>
              {mergeProgress.running && <span className="merge-progress-running">进行中…</span>}
            </div>
            <div className="merge-progress-lines">
              {mergeProgress.lines.map((ln, i) => (
                <div className={`merge-progress-line${ln.ok === false ? " is-bad" : ln.ok ? " is-ok" : ""}`} key={i}>
                  <span className="merge-progress-time">
                    {new Date(ln.at).toLocaleTimeString()}
                  </span>
                  <span className="merge-progress-text">{ln.text}</span>
                </div>
              ))}
            </div>
            {mergeProgress.report && (
              <div className="merge-report">
                <div className="merge-report-title">合并结果报告</div>
                <div className="merge-report-stats">
                  <span>共 {mergeProgress.report.total} 个文件</span>
                  <span className="is-ok">git 自动合入 {mergeProgress.report.git}</span>
                  <span className="is-ok">AI 解决 {mergeProgress.report.ai}</span>
                  <span className={mergeProgress.report.conflicted ? "is-warn" : ""}>待人工 {mergeProgress.report.conflicted}</span>
                  <span className={mergeProgress.report.failed ? "is-bad" : ""}>失败 {mergeProgress.report.failed}</span>
                  <span>耗时 {(mergeProgress.report.elapsed_ms / 1000).toFixed(1)}s</span>
                </div>
                {mergeProgress.report.files.filter((r) => r.reason).length > 0 && (
                  <div className="merge-report-detail">
                    {mergeProgress.report.files.filter((r) => r.reason).map((r) => (
                      <div className="merge-report-detail-row" key={r.path}>
                        <code>{r.path}</code> — {r.result}：{r.reason}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </Dialog>

      {open&&confirmApply&&allResolved&&<BatchReview key={checked.token}
        items={checked.files.map(({path,deleted,allow_empty})=>({path,deleted,allow_empty}))}
        destination={dstName} busy={submitting} cancel={()=>setConfirmApply(false)}
        confirm={()=>void applyMerge()}/>}

      {/* 来源侧有未提交改动：提示用户先提交（确认后自动提交再继续合并） */}
      <ConfirmDialog
        open={open&&confirmCommit}
        title="先提交未提交的改动"
        message={
          `${toMain ? "工作树" : "主工作区"}存在未提交的改动。\n\n` +
          `「提交并继续」只请求提交当前来源仓库的改动，然后重新检测。请先核对暂存状态，未跟踪或未暂存的内容可能不包含在提交中。\n` +
          `点击「跳过」只查看当前工作区差异，不提交。`
        }
        busy={committing} busyLabel="提交中…"
        confirmLabel={committing ? "提交中…" : "提交并继续"}
        cancelLabel="跳过"
        onCancel={() => setConfirmCommit(false)}
        onConfirm={() => void doCommitSource()}
      />

      {/* 合并完成后的收尾：是否删除当前工作树（不删则保留，可继续在里面开发） */}
      <Dialog
        open={open&&postMerge}
        onClose={wtDeleting?()=>{}:finishKeep}
        width={420}
        title="合并完成"
        dismissOnOverlay={false}
        footer={
          postError && !needForce ? (
            <button className="btn btn-secondary btn-sm" onClick={finishKeep}>完成</button>
          ) : needForce ? (
            <>
              <button className="btn btn-ghost btn-sm" onClick={finishKeep} disabled={wtDeleting}>
                取消
              </button>
              <button className="btn btn-danger btn-sm" onClick={() => void finishAndDelete(true)} disabled={wtDeleting}>
                {wtDeleting ? "删除中…" : "强制删除（丢弃未提交变更）"}
              </button>
            </>
          ) : (
            <>
              <button className="btn btn-ghost btn-sm" onClick={finishKeep} disabled={wtDeleting}>
                保留工作树
              </button>
              <button className="btn btn-danger btn-sm" onClick={() => void finishAndDelete(false)} disabled={wtDeleting}>
                {wtDeleting ? "删除中…" : "删除工作树"}
              </button>
            </>
          )
        }
      >
        <div className="ui-dialog-message">
          {postError && !needForce ? (
            <p>合并已完成。工作树移除结果请单独核对。</p>
          ) : needForce ? (
            <>
              <p>该工作树存在未提交变更，普通删除已被拒绝。</p>
              <p className="merge-post-note">
                继续删除会一并丢弃这些未提交的改动，且连带删除本地分支
                <code>{worktree?.branch || "（工作树分支）"}</code>。是否确认？
              </p>
            </>
          ) : (
            <>
              <p>已将工作树「{worktree?.name ?? ""}」的改动合并到主工作区。</p>
              <p className="merge-post-note">
                是否移除该工作树？留存模式会另存目录并保留分支。普通模式可能永久删除目录、关联会话和本地分支
                <code>{worktree?.branch || "（工作树分支）"}</code>。
              </p>
              <p>选择「保留工作树」则维持现状，可继续在其中开发。</p>
            </>
          )}
        </div>
        {postError && <div className="merge-error" role="alert">{postError}</div>}
      </Dialog>
    </>
  );
}

export { parseConflictMarkers, hasConflictMarkers, type ConflictHunk, computeConflicts } from "./MergeDialog.shared";
