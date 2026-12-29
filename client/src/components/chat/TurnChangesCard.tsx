/** 每轮消息下方的文件变更卡片（plan-20261018-turn-changes）
 *
 * 为什么放在消息流里：变更清单此前只在输入框上方的任务面板出现，用户回看某一轮时
 * 无法直接确认「这一轮改了哪些文件、能不能回退」。卡片按 turn 自取数据
 * （store.turnChanges），折叠状态只影响本卡片，不写全局。
 *
 * 打开方式与标题栏右上角的文件夹菜单保持同一套应用与品牌图标：
 * 资源管理器 / IDEA / 终端 / VS Code；桌面版走 Electron IPC，网页调试环境
 * 交给本机后端代开（api.openPathOnHost），任何环境都能真正点开。
 */
import { useEffect, useMemo, useState } from "react";

import { ChangeListPort } from "../../plugins/TranscriptExtrasFiles";
import { legacyExtras } from "../../plugins/TranscriptExtras";
import { api, type FileChangeOut } from "../../api/client";
import { useChatStore } from "../../store/chat";
import { usePanelStore } from "../../store/panel";
import { useUiStore } from "../../store/ui";
import { RollbackFileGroups, type RollbackFileRow } from "./RollbackFileGroups";
import {
  IconBrandExplorer,
  IconBrandIdea,
  IconBrandVSCode,
  IconBrandWindowsTerminal,
  IconCheck,
  IconChevronDown,
  IconCopy,
  IconRotateCcw,
} from "../icons";
import { Button, Collapse, Dialog, Menu, Tooltip, type MenuEntry } from "../ui";
import { FileBadge, splitFilePath } from "./FileBadge";

/** 用户手动展开过的轮次：消息流是虚拟列表，卡片滚出视口再滚回会重新挂载——
 *  默认折叠后若不记住，用户点开看文件的卡片一滚动就会自己收起。 */
const expandedTurns = new Set<number | string>();

/** 已经出现过的轮次卡片：入场动画只在「第一次出现」时播放。
 *  消息流是虚拟列表，卡片滚出视口再滚回会重新挂载——不记下来的话每次滚动都会重播一遍。 */
const enteredTurns = new Set<number | string>();

/** 列表首次展示的最大行数（其余收进「展开」）。
 *  默认 5 行：变更卡片是每轮都出现的辅助信息，默认铺 10 行会把消息流拉得很长。 */
const PAGE_SIZE = 5;

/** 打开目标：与标题栏右上角文件夹菜单一致 */
type OpenTarget = "explorer" | "idea" | "terminal" | "vscode";

const TARGET_LABEL: Record<OpenTarget, string> = {
  explorer: "资源管理器",
  idea: "IDEA",
  terminal: "终端",
  vscode: "VS Code",
};

/** 是否为绝对路径（Windows 盘符 / UNC / POSIX 根）。 */
function isAbsolutePath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\") || p.startsWith("/");
}

/** 项目根 + 相对路径：统一成 /，避免 Windows 反斜杠混进 URL 与剪贴板。
 *  写盘记录里的 path 由模型原样传入，可能本身就是绝对路径——此前无条件拼项目根，
 *  会得到 `D:\proj\D:\proj\a.ts` 这类非法路径：IDEA 报「无效路径」、资源管理器静默无反应。 */
function toAbsPath(root: string, rel: string): string {
  const clean = rel.replace(/\\/g, "/");
  if (isAbsolutePath(clean)) return clean;
  if (!root) return clean;
  return `${root.replace(/\\/g, "/").replace(/\/+$/, "")}/${clean}`;
}

/** 父目录（终端只按目录打开：文件在部分终端里无法直接打开）。 */
function parentDirPath(abs: string): string {
  const clean = abs.replace(/\\/g, "/").replace(/\/+$/, "");
  const i = clean.lastIndexOf("/");
  const dir = i > 0 ? clean.slice(0, i) : clean;
  // 盘符根（D:）补回分隔符，避免终端拿到裸盘符
  return /^[A-Za-z]:$/.test(dir) ? `${dir}/` : dir;
}

/** plan-20261026-round-changes：整组轮次归一化——只保留正整数、去重升序。
 *  首项必须等于基底轮 turnId（缓存就写在它上面），且组内不得出现比它更小的轮次，
 *  否则退回单轮：宁可少聚合也不能把另一张卡的数据读到自己头上。 */
function normalizeRoundIds(turnId: number, turnIds?: readonly number[]): number[] {
  const valid = (turnIds ?? []).filter((id) => Number.isInteger(id) && id > 0);
  const uniq = Array.from(new Set(valid)).sort((a, b) => a - b);
  if (uniq.length === 0 || uniq[0] !== turnId) return [turnId];
  return uniq;
}

function targetIcon(target: OpenTarget, size = 15) {
  switch (target) {
    case "idea": return <IconBrandIdea size={size} />;
    case "terminal": return <IconBrandWindowsTerminal size={size} />;
    case "vscode": return <IconBrandVSCode size={size} />;
    default: return <IconBrandExplorer size={size} />;
  }
}

export function TurnChangesCard({ turnId, turnIds }: { turnId: number; turnIds?: readonly number[] }) {
  /** 整组轮次（基底轮 + 本轮结束后后台事件唤醒的续跑轮）——整轮只展示、只撤销一张卡。
   *  只接受正整数、去重升序，且首项必须是基底轮 turnId：口径不对时退回单轮，
   *  宁可少聚合也不能读错缓存键（清单缓存恒写在基底轮键上）。 */
  const roundIds = normalizeRoundIds(turnId, turnIds);
  const roundSig = roundIds.join(",");

  const files = useChatStore((s) => s.turnChanges[turnId]);
  const loadTurnChanges = useChatStore((s) => s.loadTurnChanges);
  const latestChangeTurnId = useChatStore((s) => s.latestChangeTurnId);
  /** 撤销锁是否已拉到：未拉到 ≠ 不允许撤销（切会话瞬间 / 请求失败都会是 null）。 */
  const revertLockLoaded = useChatStore((s) => s.revertLockLoaded);
  const revertTurnFiles = useChatStore((s) => s.revertTurnFiles);
  const currentProjectId = useChatStore((s) => s.currentProjectId);
  const projects = useChatStore((s) => s.projects);
  const setFlowError = useChatStore((s) => s.setFlowError);

  const iconSmall = useUiStore((s) => Math.max(10, Math.round(s.globalFontSize * .92)));
  const openTurnFile = usePanelStore((s) => s.openTurnFile);

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [reverting, setReverting] = useState(false);
  /** 撤销被严格拒绝时的原因（文件在本轮之后被改动）；非空时撤销弹窗显示「已取消」视图 */
  const [rejected, setRejected] = useState<{ message: string; conflicts: Array<{ path: string; reason: string }> } | null>(null);

  // 未加载、或缓存还是单轮口径时补拉：effect 内直接读最新 store，不依赖 files——
  // 否则「加载完成」会再触发一次拉取。
  useEffect(() => {
    const st = useChatStore.getState();
    if (st.turnChanges[turnId] !== undefined && st.turnChangesSig[turnId] === roundSig) return;
    // 初次虚拟测量和高速划过的瞬态节点不发请求；预热和可见卡共用请求通道。
    const owner = st.currentSessionId;
    const timer = window.setTimeout(() => {
      if (owner !== useChatStore.getState().currentSessionId) return;
      void loadTurnChanges(turnId, roundSig.split(",").map(Number).slice(1), "visible");
    }, 90);
    return () => window.clearTimeout(timer);
  }, [turnId, roundSig, loadTurnChanges]);

  // 撤销顺序锁：只有最新有文件改动的轮次可撤销，更早的轮次要先撤销后面的。
  // 锁未拉到（切会话瞬间 / 请求失败）时按钮也禁用，但提示文案必须说实话——
  // 此前一律显示「请先撤销更新轮次的改动」，把加载态误报成「你可能还有更晚的改动」。
  const canRevert = latestChangeTurnId != null && roundIds.includes(latestChangeTurnId);
  const revertHint = canRevert
    ? ""
    : revertLockLoaded
      ? "请先撤销更晚轮次的改动"
      : "正在读取本会话的可撤销状态…";
  function openFile(path: string, mode: "content" | "diff") {
    const list = files ?? [];
    void openTurnFile({ turnId, extraTurnIds: roundIds.slice(1), files: list, index: 0, mode }, list.findIndex(f => f.path === path), mode);
  }

  function closeRevert() {
    setConfirmOpen(false);
    // 关闭动画结束前保留「已取消」视图，避免淡出过程中内容瞬间切回确认文案
    window.setTimeout(() => setRejected(null), 300);
  }

  async function confirmRevert() {
    setReverting(true);
    try {
      const res = await revertTurnFiles(turnId, false, roundIds.slice(1));
      // 严格拒绝：弹窗切到「已取消」视图，逐文件说明原因（未动任何文件）；
      // 其余失败已由 store 写进消息流错误卡，这里只解除忙碌态、允许关闭弹窗
      if (res.ok) setConfirmOpen(false);
      else if (res.conflicts) setRejected({ message: res.message ?? "撤销已取消", conflicts: res.conflicts });
    } finally {
      // plan-20261018-turn-changes-fix：必须 finally——store 若在 setFlowError / 状态写入阶段
      // 抛出同步异常，reverting 会永久停在 true，按钮与弹窗一起钉死在「撤销中…」。
      setReverting(false);
    }
  }


  if (!files?.length) return null;
  const root = projects.find((p) => p.id === currentProjectId)?.path ?? "";
  return <>
    <ChangeListCard identity={turnId} files={files} root={root} onOpen={openFile}
      reportError={(reason) => setFlowError(reason, turnId)}
      actions={(
        <Tooltip content={revertHint}>
          <span className="tcc-revert" onClick={(e) => e.stopPropagation()}>
            <Button
              variant="ghost"
              size="sm"
              icon={<IconRotateCcw size={iconSmall} />}
              disabled={!canRevert || reverting}
              onClick={() => setConfirmOpen(true)}
            >
              撤销
            </Button>
          </span>
        </Tooltip>
      )}
    />
      <Dialog open={confirmOpen} onClose={reverting ? () => {} : closeRevert}
        width={rejected ? 500 : 560} title={rejected ? "无法撤销" : "撤销文件改动"}
        footer={rejected ? <Button variant="secondary" onClick={closeRevert}>知道了</Button> : <>
          <Button variant="secondary" disabled={reverting} onClick={closeRevert}>取消</Button>
          <Button variant="danger" loading={reverting} onClick={() => void confirmRevert()}>确认撤销</Button>
        </>}
      >
        <p className="rb-impact">{rejected
          ? `${rejected.conflicts.length} 个文件无法安全撤销，本次未修改任何文件。`
          : `将撤销本轮 ${files.length} 个文件的改动，保留对话。此操作不可恢复。`}</p>
        <RollbackFileGroups<RollbackFileRow> key={`${turnId}:${rejected ? "rejected" : "confirm"}`}
          files={rejected
            ? rejected.conflicts.map((file) => ({ ...file, conflict: true }))
            : files.map((file) => ({ path: file.path, conflict: false, action: file.action === "added" ? "delete" : "restore" }))}
          showAction={!rejected} />
      </Dialog>
  </>;
}

/** plan-20261213-shared-flow：外部软件不一定给出行数或可撤销快照。无证据不展示零行、不开放撤销。 */
export type ChangeCardFile = Pick<FileChangeOut, "path" | "action"> & Partial<Pick<FileChangeOut, "additions" | "deletions">>;
export function ChangeListCard({ identity, files, root, onOpen, reportError, actions, leading, title }: {
  identity: string | number;
  files: readonly ChangeCardFile[];
  root: string;
  onOpen: (path: string, mode: "content" | "diff") => void;
  reportError: (reason: string) => void;
  actions?: React.ReactNode;
  leading?: React.ReactNode;
  title?: string;
}) {
  // 图标与徽标随全局字号等比缩放，避免缩小正文后图标显得过重。
  const fontSize = useUiStore((s) => s.globalFontSize);
  const iconMain = Math.max(11, Math.round(fontSize * 1.15));
  const iconSmall = Math.max(10, Math.round(fontSize * 0.92));
  const badgeSize = Math.max(13, Math.round(fontSize * 1.3));

  /** 默认折叠：变更卡片是每轮都出现的辅助信息，默认铺开列表会把消息流拉得很长，
   *  用户按需点开查看（表头已显示文件数与该轮增删行数，信息不丢失）。
   *  用户点开过的轮次记在 expandedTurns，虚拟列表重挂载后仍保持展开。 */
  const [collapsed, setCollapsed] = useState(() => !expandedTurns.has(identity));
  const [showAll, setShowAll] = useState(false);
  /** 刚复制的菜单项 key；2 秒后回退文案（不依赖全局 toast） */
  const [copied, setCopied] = useState<string | null>(null);
  /** 首次挂载时读一次：这张卡此前从未展示过才播放入场（见 enteredTurns） */
  const [playEnter] = useState(() => !enteredTurns.has(identity));
  useEffect(() => {
    if (files && files.length > 0) enteredTurns.add(identity);
  }, [files, identity]);

  // 复制反馈自动回退
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(null), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const totals = useMemo(() => {
    const measured = files.filter(hasStats);
    if (measured.length !== files.length) return null;
    return measured.reduce((acc, c) => ({ add: acc.add + c.additions, del: acc.del + c.deletions }), { add: 0, del: 0 });
  }, [files]);
  if (!files.length) return null;
  const legacy=legacyExtras();
  const restCount=Math.max(0,files.length-PAGE_SIZE);
  const hasDesktop = typeof window !== "undefined" && !!window.chatcoderAPI;

  /** 用外部应用打开：桌面版走 IPC，网页调试环境由本机后端代开 */
  async function openWith(target: OpenTarget, abs: string) {
    // 终端按目录打开：部分终端无法直接打开文件（用户口径）。
    const targetPath = target === "terminal" ? parentDirPath(abs) : abs;
    if (!root && !isAbsolutePath(targetPath)) {
      reportError("项目目录不可用，请先确认工作区路径");
      return;
    }
    try {
      if (!hasDesktop) {
        const res = await api.openPathOnHost(targetPath, target);
        if (!res.ok) reportError(`打开失败：${res.error ?? "未知原因"}`);
        return;
      }
      if (target === "explorer") {
        // 资源管理器：文件定位、目录直接打开。失败要提示——旧实现不看返回值，
        // 路径拼错 / 文件已被删除时图标静默无效，用户只会看到「点了没反应」。
        if (!window.chatcoderAPI?.showItemInFolder) {
          reportError("此客户端暂不支持在资源管理器中定位文件");
          return;
        }
        const res = await window.chatcoderAPI.showItemInFolder(abs);
        if (res && !res.ok) reportError(`打开失败：${res.error ?? "路径不存在"}`);
        return;
      }
      const res = await window.chatcoderAPI?.openInApp?.(target, targetPath);
      if (!res || res.ok === false) reportError(`打开失败：${res?.error ?? "未找到可用的应用"}`);
    } catch (e) {
      reportError(`打开失败：${String(e)}`);
    }
  }

  async function copyText(text: string, key: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
    } catch {
      reportError("无法写入剪贴板，请检查复制权限");
    }
  }

  function menuEntries(path: string, abs: string): MenuEntry[] {
    const rel = path.replace(/\\/g, "/");
    const absKey = `${rel}|abs`;
    const relKey = `${rel}|rel`;
    const targets: OpenTarget[] = ["explorer", "idea", "terminal", "vscode"];
    const entries: MenuEntry[] = targets.map((t) => ({
      key: t,
      label: TARGET_LABEL[t],
      icon: targetIcon(t, iconMain),
      onSelect: () => void openWith(t, abs),
      // 打开方式与复制路径分两组，复制项不会被误当成「打开」
      divider: t === "vscode",
    }));
    entries.push(
      {
        key: "copy-abs",
        label: copied === absKey ? "已复制" : "复制绝对路径",
        icon: copied === absKey ? <IconCheck size={iconSmall} /> : <IconCopy size={iconSmall} />,
        onSelect: () => void copyText(abs, absKey),
      },
      {
        key: "copy-rel",
        label: copied === relKey ? "已复制" : "复制相对路径",
        icon: copied === relKey ? <IconCheck size={iconSmall} /> : <IconCopy size={iconSmall} />,
        onSelect: () => void copyText(rel, relKey),
      },
    );
    // 保留既有复制项使用 / 的约定；只有确实不同的 Windows 原文才提供无损副本。
    if (rel !== path) {
      const rawKey = path + "|raw";
      entries.push({
        key: "copy-raw",
        label: copied === rawKey ? "已复制" : "复制原始路径",
        icon: copied === rawKey ? <IconCheck size={iconSmall} /> : <IconCopy size={iconSmall} />,
        onSelect: () => void copyText(path, rawKey),
      });
    }
    return entries;
  }

  /** 展开 / 收起：记住用户手动展开过的轮次，供重挂载后恢复（见 expandedTurns）。
   *  用函数式更新：记忆必须跟着真实下一态走，连点两次时读闭包旧值会记反。 */
  function toggleCollapsed() {
    setCollapsed((v) => {
      if (v) expandedTurns.add(identity);
      else expandedTurns.delete(identity);
      return !v;
    });
  }

  /** 单个文件行（首屏行与「展开其余」里的行共用） */
  const renderRow = (c: ChangeCardFile) => {
    const rel = c.path.replace(/\\/g, "/");
    const abs = toAbsPath(root, c.path);
    const { dir, name } = splitFilePath(c.path);
    const deleted = c.action === "deleted";
    return (
      <div className={`tcc-row${deleted ? " is-deleted" : ""}`} key={c.path}
        onClick={() => onOpen(c.path, deleted ? "diff" : "content")}>

        <FileBadge path={c.path} size={badgeSize} />
        {/* 文件名 / 目录被截断时，悬停显示完整相对路径（plan-20261019-toolcard-v2） */}
        <Tooltip content={rel} side="top">
          <Button variant="ghost" size="xs" className="tcc-path" aria-label={`查看文件：${name}`}
            onClick={e => { e.stopPropagation(); onOpen(c.path, deleted ? "diff" : "content"); }}>
            <span className="tcc-name">{name}</span>
            {dir && <span className="tcc-dir">{dir}</span>}
          </Button>
        </Tooltip>
        {deleted && <span className="tcc-tag">已删除</span>}
        {hasStats(c) && <span className="tcc-stat">
          <span className="tcc-add">+{c.additions}</span>
          {c.deletions > 0 && <span className="tcc-del">-{c.deletions}</span>}
        </span>}
        <div className="tcc-row-ops" onClick={e => e.stopPropagation()}>
          <Button variant="outline" size="sm" onClick={() => onOpen(c.path, "diff")}>
            审查
          </Button>
          {/* 「打开 ⌄」是分体按钮：左侧直接打开，右侧角标选应用。已删除的文件无从打开，整组隐藏 */}
          {!deleted && (
            <span className="tcc-split">
              <Button variant="outline" size="sm" onClick={() => void openWith("explorer", abs)}>
                打开
              </Button>
              <Menu
                align="end"
                trigger={
                  <button type="button" className="tcc-split-caret" aria-label={`选择打开方式：${name}`}>
                    <IconChevronDown size={iconSmall} />
                  </button>
                }
                entries={menuEntries(c.path, abs)}
              />
            </span>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className={`tcc-card${collapsed ? " is-collapsed" : ""}${playEnter ? " is-entering" : ""}`}>
      {/* 表头整行都可点开/收起（用户直觉：点标题行就该展开），
          内部箭头与撤销按钮各自 stopPropagation，避免一次点击触发两次或误触撤销。 */}
      <div
        className="tcc-head"
        onClick={toggleCollapsed}
      >
        <button
          type="button"
          className={`tcc-chev${collapsed ? "" : " is-open"}`}
          aria-label={collapsed ? "展开本轮文件变更" : "收起本轮文件变更"}
          aria-expanded={!collapsed}
          onClick={(e) => { e.stopPropagation(); toggleCollapsed(); }}
        >
          <IconChevronDown size={iconMain} />
        </button>
        {leading && <span className="tcc-leading" aria-hidden>{leading}</span>}
        <span className="tcc-count">{title ?? `${files.length} 个文件已更改`}</span>
        {totals && <span className="tcc-stat">
          <span className="tcc-add">+{totals.add}</span>
          <span className="tcc-del">-{totals.del}</span>
        </span>}
        <span className="tcc-spacer" />
        {actions}
      </div>

      {/* plan-20261019-motion-sweep：整张列表的展开 / 收起走 Collapse（真实高度过渡，收起结束才卸载，
          children 用函数——折叠时不构造文件行），此前是 `{!collapsed && …}` 条件渲染，
          点表头列表瞬间出现 / 消失。 */}
      <Collapse open={!collapsed} lazy>
        {() => !legacy ? (
          <ChangeListPort key={identity} view={{
            files,size:badgeSize,small:iconSmall,showAll,limit:PAGE_SIZE,
            more:()=>setShowAll(value=>!value),
            resolve:path=>{
              const abs=toAbsPath(root,path);
              return {
                ...splitFilePath(path),
                open:mode=>onOpen(path,mode),
                show:()=>void openWith("explorer",abs),
                menu:()=>menuEntries(path,abs),
              };
            },
          }}/>
        ) : (
          <div className="tcc-list">
            {files.slice(0,PAGE_SIZE).map(renderRow)}
            {restCount > 0 && <Collapse open={showAll} lazy>{() => files.slice(PAGE_SIZE).map(renderRow)}</Collapse>}

            {restCount > 0 && (
              <div className="tcc-more">
                <Button variant="ghost" size="xs" onClick={() => setShowAll((v) => !v)}>
                  {showAll ? "收起" : `展开其余 ${restCount} 个文件`}
                </Button>
              </div>
            )}
          </div>
        )}
      </Collapse>
    </div>
  );
}

function hasStats(file: ChangeCardFile): file is Required<ChangeCardFile> {
  return typeof file.additions === "number" && typeof file.deletions === "number";
}
