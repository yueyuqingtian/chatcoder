/** 输入框左下工作区（plan-20261009-ui U2，参考图3/图7）。
 *
 * 首页：可点击 → 浮窗（搜索名称或路径 / 项目列表带图标与路径 / 新建项目）；
 * 会话中：只读展示当前会话所在项目（锁形图标 + 提示「会话开始后不可更换」），工作树会话额外显示分支。 */
import { useMemo, useRef, useState, useEffect, useLayoutEffect, useId } from "react";
import type { ProjectOut } from "../../api/client";
import { Button, Empty, Input, Popover, Tooltip, type PopoverPlacement } from "../ui";
import { IconChevronDown, IconGitBranch, IconLock, IconPlus, IconSearch } from "../icons";
import { ProjectIcon } from "../project/ProjectIcon";
import { projectCaption as projectName } from "../iconkit/fileNames";
import { openProjectDialog } from "../../store/projectDialog";
import { WorkspaceChoicesPort } from "../../plugins/WorkspaceChoices";
import { useUiStore } from "../../store/ui";

/** 列表高度上下限与浮层非列表部分（搜索框 + 分隔线 + 新建行 + 内边距）的近似高度 */
const LIST_MAX_PX = 320;
const LIST_MIN_PX = 120;
const CHROME_PX = 120;

export function WorkspaceChip({ projects, currentId, locked, branch, onSelect, variant = "chip" }: {
  projects: ProjectOut[];
  currentId: number | null;
  /** 会话已开始：只读 */
  locked: boolean;
  /** 工作树会话的分支名 */
  branch?: string | null;
  onSelect: (id: number) => void;
  /** plan-114-449：inline = 首页标语里的下划线文字触发（浮窗向下弹出），与输入框下的 chip 共用同一列表 */
  variant?: "chip" | "inline";
}) {
  const en = useUiStore((s) => s.language === "en");
  const listId = useId();
  const help = en ? "The workspace can’t be changed after a session starts." : "会话已开始，工作区不可更换";
  const choose = en ? "Choose project" : "选择项目";
  const search = en ? "Search by name or path" : "搜索名称或路径";
  const [keyboard, setKeyboard] = useState(true);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [hl, setHl] = useState(0);
  const btnRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  /** 弹出方向与列表可用高度：按触发器上下两侧的剩余空间决定，保证浮层完整可见、列表内部滚动 */
  const [place, setPlace] = useState<PopoverPlacement>(variant === "inline" ? "bottom-start" : "top-start");
  const [listMax, setListMax] = useState(LIST_MAX_PX);
  const [geometry, setGeometry] = useState("");
  const current = useMemo(() => projects.find((p) => p.id === currentId) ?? null, [projects, currentId]);
  const q = query.trim().toLowerCase();
  const list = useMemo(
    () => !q ? projects : projects.filter((p) => projectName(p).toLowerCase().includes(q) || p.path.toLowerCase().includes(q)),
    [projects, q],
  );

  const active = Math.max(0, Math.min(hl, list.length - 1));
  useEffect(() => {
    if (!open) return;
    const t = window.setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 30);
    return () => window.clearTimeout(t);
  }, [open]);

  // 同一个浮层横跨断点时不重挂载搜索框，避免中断组词。只在展示时订阅视口和锚点。
  useLayoutEffect(() => {
    const btn = btnRef.current;
    if (!open || !btn) return;
    function fit() {
      if (!btn?.isConnected) return;
      const r = btn.getBoundingClientRect();
      const column = btn.closest(".workspace")?.getBoundingClientRect();
      const below = Math.min(window.innerHeight, column?.bottom ?? window.innerHeight) - r.bottom;
      const above = r.top - Math.max(0, column?.top ?? 0);
      const canOpenBelow = below >= LIST_MIN_PX + CHROME_PX;
      const down = variant === "inline" ? canOpenBelow || below >= above : below > above && canOpenBelow;
      const room = down ? below : above;
      setPlace(down ? "bottom-start" : "top-start");
      setListMax(Math.max(64, Math.min(LIST_MAX_PX, Math.floor(room - CHROME_PX - 16))));
      setGeometry([window.innerWidth, window.innerHeight, r.x, r.y, room].map(Math.round).join(":"));
    }
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(btn);
    const column = btn.closest(".es-home, .workspace");
    if (column) observer.observe(column);
    window.addEventListener("resize", fit);
    return () => { observer.disconnect(); window.removeEventListener("resize", fit); };
  }, [open, variant]);

  if (locked) {
    return (
      <Tooltip content={current ? [projectName(current), current.path, branch, help].filter(Boolean).join("\n") : help} side="top">
        <span className="cc-ws is-locked" tabIndex={0}>
          {current ? <ProjectIcon icon={current.icon} color={current.color} size={14} /> : null}
          <span className="cc-ws-name">{current ? projectName(current) : en ? "Unknown project" : "未知项目"}</span>
          {branch && (
            <span className="cc-ws-branch"><IconGitBranch size={12} />{branch}</span>
          )}
          <IconLock size={12} className="cc-ws-lock" />
        </span>
      </Tooltip>
    );
  }

  const pick = (p: ProjectOut) => {
    onSelect(p.id);
    setOpen(false);
    btnRef.current?.focus({ preventScroll: true });
  };
  function toggle() {
    if (!open) {
      setQuery("");
      setKeyboard(true);
      setHl(Math.max(0, projects.findIndex(p => p.id === currentId)));
    }
    setOpen(!open);
  }

  return (
    <div className={"cc-anchor" + (variant === "inline" ? " es-ws-anchor" : "")}>
      <Button
        variant="ghost" size="sm"
        ref={btnRef}
        type="button"
        className={variant === "inline"
          ? "es-ws-trigger" + (open ? " is-open" : "")
          : "cc-ws" + (open ? " is-open" : "") + (current ? "" : " is-empty")}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={toggle}
      >
        {(current ? <ProjectIcon icon={current.icon} color={current.color} size={14} /> : <IconPlus size={13} />)}
        <span className={variant === "inline" ? "es-ws-name" : "cc-ws-name"}>{current ? projectName(current) : choose}</span>
        <IconChevronDown size={variant === "inline" ? 14 : 12} className="cc-chip-caret" />
      </Button>
      <Popover open={open} onClose={() => {
        const inside = btnRef.current?.parentElement?.contains(document.activeElement);
        setOpen(false);
        if (inside) btnRef.current?.focus({ preventScroll: true });
      }} placement={place} geometryKey={geometry} className="cc-ws-pop" role="dialog" ignoreRefs={[btnRef]} aria-label={choose}>
        <div className="pop-search">
          <IconSearch size={14} />
          <Input
            ref={inputRef}
            value={query}
            placeholder={search}
            role="combobox"
            aria-label={search}
            aria-expanded={open}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={list[active] ? listId + "-" + list[active].id : undefined}
            onChange={(e) => { setKeyboard(true); setHl(0); setQuery(e.target.value); }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter") {
                e.preventDefault();
                const p = list[active];
                if (p) pick(p);
                return;
              }
              const page = Math.max(1, Math.floor(listMax / 64));
              const jump = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 :
                e.key === "PageDown" ? page : e.key === "PageUp" ? -page :
                !query && e.key === "Home" ? -list.length : !query && e.key === "End" ? list.length : 0;
              if (!jump || !list.length) return;
              e.preventDefault();
              setKeyboard(true);
              setHl(Math.max(0, Math.min(list.length - 1, active + jump)));
            }}
          />
        </div>
        {list.length ? (
          <WorkspaceChoicesPort items={list} listId={listId} selected={currentId} label={en ? "Projects" : "项目"}
            height={listMax} active={active} keyboard={keyboard} geometry={geometry}
            name={projectName} point={(i) => { setKeyboard(false); setHl(i); }} pick={pick} />
        ) : (
          <div id={listId} className="pop-scroll" role="listbox" aria-label={en ? "Projects" : "项目"} style={{ maxHeight: listMax }}>
            <Empty size="sm" mood={projects.length === 0 ? "calm" : "think"} title={projects.length === 0 ? (en ? "Create a project to get started." : "还没有项目，先新建一个吧")
              : en ? "No projects match “" + query + "”." : `没有匹配「${query}」的项目`} />
          </div>
        )}
        <div className="pop-sep" />
        <button type="button" className="pop-item" onClick={() => { setOpen(false); openProjectDialog({ mode: "create" }); }}>
          <span className="pop-item-icon"><IconPlus size={15} /></span>
          <span className="pop-item-title">{en ? "New project" : "新建项目"}</span>
        </button>
      </Popover>
    </div>
  );
}
