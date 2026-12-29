/** 更新内容展示的共用件（plan-405-1900）
 *
 * 关于页「新版本内容 / 更新历史」与升级后首启弹窗此前各写一套：一处是彩色圆形图标 + 分组标题，
 * 一处是卡片套卡片的原样 Markdown，同一份更新说明在三处长得都不一样。
 * 现统一为「左列分组标签 + 右列条目」的两栏排版：分组靠文字与颜色区分，不再叠图标与角标；
 * 不符合「### 分组 + - 条目」结构的说明（如 GitHub 自由格式）回落 Markdown 原样渲染。 */
import { MarkdownContent } from "../MarkdownContent";

import { parseReleaseGroups, describeDownload } from "../../../../frontend/src/core/releaseNotes";
export { parseReleaseGroups, countReleaseItems, type ReleaseGroup, type ReleaseTone } from "../../../../frontend/src/core/releaseNotes";

export function ReleaseNotesView({ notes, empty = "暂无更新说明" }: { notes?: string; empty?: string }) {
  const groups = parseReleaseGroups(notes);
  if (!notes?.trim()) return <div className="rn-empty">{empty}</div>;
  if (!groups) {
    return <div className="rn-raw release-notes"><MarkdownContent>{notes}</MarkdownContent></div>;
  }
  return (
    <div className="rn-groups">
      {groups.map((g) => (
        <section key={g.title} className={"rn-group tone-" + g.tone}>
          <div className="rn-tag">{g.title}</div>
          <ul className="rn-list release-notes">
            {g.items.map((it, j) => <li key={j}><MarkdownContent>{it}</MarkdownContent></li>)}
          </ul>
        </section>
      ))}
    </div>
  );
}

/** 下载进度：百分比为主读数，大小 / 速度 / 剩余时间作次要信息（tabular 数字，跳动时不抖动布局）。
 *  plan-20261021-usage-update：「连接中」没有进度可言，用不定长滑块而不是 0% 的空条；
 *  断网 / 重试时保留已下载的百分比，只把条调成静止的弱色，避免看起来像卡死或归零。 */
export function UpdateProgress({ percent, transferred, total, bytesPerSecond, phase, source }: {
  percent: number; transferred?: number; total?: number; bytesPerSecond?: number;
  phase?: "connecting" | "downloading" | "waiting" | "retrying" | "verifying"; source?: string;
}) {
  const { p, connecting, stalled, sub } = describeDownload({ percent, transferred, total, bytesPerSecond, phase, source });
  return (
    <div className="upd-prog">
      <div
        className={"upd-prog-track" + (connecting ? " is-indeterminate" : "") + (stalled ? " is-stalled" : "")}
        role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={connecting ? undefined : p}
      >
        <div className="upd-prog-fill" style={connecting ? undefined : { width: `${p}%` }} />
      </div>
      <div className="upd-prog-meta">
        <span className="upd-prog-pct">{connecting ? "连接中…" : `${p}%`}</span>
        <span className="upd-prog-sub">{sub}</span>
      </div>
    </div>
  );
}
