/** 工作树接口有两种有效结果：传统移除，或可恢复地退役。切勿把“移出列表”直接描述成删除磁盘内容。 */
export type WorktreeRemoval = {
  ok: boolean; branch?: string | null; branch_deleted?: boolean;
  deleted_sessions?: number; detached?: boolean; retained?: boolean; retired_path?: string;
};

export type WorktreeCleanup = {
  ok: boolean; cleaned: number; skipped?: number; stale: Array<{ id: number; name: string; path: string }>;
};

export function removalNotice(result: WorktreeRemoval, name?: string) {
  if (result?.ok !== true) throw new Error("未收到工作树操作确认，请刷新后核对。");
  const title = "工作树" + (name ? "「" + name + "」" : "");
  if (result.retained) {
    const path = result.retired_path?.trim();
    const branch = result.branch_deleted === false ? "本地分支仍保留。" : "";
    return title + "已移出列表。" + branch + (path ? "目录保留在：" + path : "目录已保留，请核对留存位置。");
  }
  return "已删除" + title + "。" +
    (result.deleted_sessions ? "另已删除 " + result.deleted_sessions + " 个会话及消息。" : "") +
    (result.branch_deleted === false ? "本地分支仍保留。" : "");
}

export function cleanupNotice(result: WorktreeCleanup) {
  if (result?.ok !== true || !Array.isArray(result.stale) || result.cleaned !== result.stale.length) {
    throw new Error("未收到完整清理结果，请刷新后核对。");
  }
  const skipped = result.skipped ?? 0;
  const count = result.cleaned;
  const names = result.stale.slice(0, 10).map(x => x.name).join("、");
  const done = count ? "已清理 " + count + " 个失效项：" + names + (count > 10 ? " 等。" : "。") :
    skipped ? "本次未清理任何登记。" : "没有失效的工作树。";
  return done + (skipped ? "跳过 " + skipped + " 项，相关登记未改动。" : "");
}

type Failure = { status?: number; code?: string; message?: string; detail?: unknown };

export function removalIssue(error: unknown) {
  const e = error as Failure | null;
  const detail = e?.detail as { recovery_required?: boolean; retired_path?: string } | null;
  if (detail?.recovery_required === true) {
    const path = typeof detail.retired_path === "string" ? detail.retired_path.trim() : "";
    return "原工作树已留存，登记尚未完成。请核对留存目录后再处理登记，勿重复创建或强制删除。" +
      (path ? "目录：" + path : "");
  }
  if (e?.status === 403) return "当前未获准移除工作树。请检查本机工作区授权；不要尝试强制删除。";
  if (e?.status === 409) return "工作树状态不允许移除。请先核对分支、目录或关联任务，再刷新列表。";
  return "";
}

// 兼容旧服务仅返回中文说明的未提交变更；超时、拒绝授权和登记待恢复均不能转入强制删除。
export function isDirtyRefusal(error: unknown) {
  const e = error as Failure | null;
  return e?.status === 400 && !removalIssue(error) &&
    typeof e.message === "string" && e.message.includes("工作树存在未提交变更");
}
