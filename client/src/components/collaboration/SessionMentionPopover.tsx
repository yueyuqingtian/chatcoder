/** plan-20261213-collab-v2：协作模式 @ 引用其他会话（常规会话 + 其他协作会话）选择器。 */
import { useLayoutEffect, useState, type RefObject } from "react";
import { mentionChoices, mentionLimit, mentionMaxSelected } from "../../../../frontend/src/core/roomMentions";
import { MentionOptions } from "../../plugins/RoomMentions";
import { legacyRoom } from "../../plugins/RoomRolesBridge";
import { Badge, Button, Input, Switch } from "../ui";
import { icon } from "./Common";
import type { CollabSessionCandidate, SessionRefItem } from "./model";
import { botApi } from "./store";

type Props = {
  open: boolean;
  /** "at" 表示在输入框输入 @ 触发（不抢焦点、跟随输入过滤）；"button" 表示点击工具栏按钮打开（内嵌搜索框、支持多选）。 */
  mode: "at" | "button";
  externalQuery?: string;
  roomId: number;
  projectId: number;
  selected: SessionRefItem[];
  activeIdx: number;
  listRef: RefObject<HTMLDivElement>;
  onActiveIdxChange: (idx: number) => void;
  onHitsChange: (hits: CollabSessionCandidate[]) => void;
  onPick: (item: SessionRefItem) => void;
  onClose: () => void;
  onFocusInput?: () => void;
};

export function SessionMentionContent({
  open,
  mode,
  externalQuery = "",
  roomId,
  projectId,
  selected,
  activeIdx,
  listRef,
  onActiveIdxChange,
  onHitsChange,
  onPick,
  onClose,
  onFocusInput,
}: Props) {
  const [innerQuery, setInnerQuery] = useState("");
  const [allProjects, setAllProjects] = useState(false);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [loading, setLoading] = useState(false);
  const [hits, setHits] = useState<CollabSessionCandidate[]>([]);

  const effectiveQuery = mode === "at" ? externalQuery : innerQuery;
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const listId = "co-" + roomId + "-mentions";

  // 切换关键词或范围时使输入框键盘候选和弹窗同时失效。不能只清掉视觉列表。
  useLayoutEffect(() => {
    setHits([]);
    onHitsChange([]);
    setFailed(false);
    onActiveIdxChange(0);
    if (!open) {
      setInnerQuery("");
      return;
    }
    const ctrl = new AbortController();
    setLoading(true);
    const timer = window.setTimeout(() => {
      void botApi.sessionCandidates({
        room_id: roomId, project_id: projectId, all_projects: allProjects, query: effectiveQuery.trim(),
        include_archived: includeArchived, limit: mentionLimit,
      }, ctrl.signal).then(rows => {
        if (ctrl.signal.aborted) return;
        const found = mentionChoices(rows, roomId, projectId, allProjects, includeArchived);
        setHits(found);
        onHitsChange(found);
      }).catch(() => {
        if (!ctrl.signal.aborted) setFailed(true);
      }).finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    }, mode === "at" ? 90 : 140);
    return () => {
      ctrl.abort();
      window.clearTimeout(timer);
    };
  }, [open, mode, roomId, projectId, allProjects, includeArchived, effectiveQuery, retry, onActiveIdxChange, onHitsChange]);

  const isSelected = (item: CollabSessionCandidate) =>
    selected.some((s) => s.kind === item.kind && s.id === item.id);

  const atLimit = selected.length >= mentionMaxSelected;
  function choose(item: CollabSessionCandidate) {
    if (loading || !item || (atLimit && !isSelected(item))) return;
    onPick({
      kind: item.kind,
      id: item.id,
      title: item.title,
      project_name: item.project_name,
    });
  }

  return (
    <>
      <div
        className="co-session-pop-head"
        onMouseDown={(e) => {
          if (mode === "at") e.preventDefault();
        }}
      >
        <strong>引用其他会话上下文</strong>
        {mode === "at" ? (
          <span className="co-session-pop-hint">
            {effectiveQuery.trim() ? `筛选：${effectiveQuery.trim()}` : "继续输入关键词筛选"}
          </span>
        ) : (
          <Button size="xs" variant="ghost" onClick={onClose}>完成</Button>
        )}
      </div>

      {mode === "button" && (
        <Input
          autoFocus
          size="sm"
          aria-label="搜索历史会话"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={listId}
          aria-activedescendant={hits[activeIdx] ? listId + "-" + activeIdx : undefined}
          placeholder="搜索常规会话或协作会话标题…"
          value={innerQuery}
          clearable
          onChange={(e) => setInnerQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || !hits.length) return;
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              const next = (activeIdx + (e.key === "ArrowUp" ? -1 : 1) + hits.length) % hits.length;
              onActiveIdxChange(next);
              listRef.current?.querySelectorAll('[role="option"]')[next]?.scrollIntoView({ block: "nearest" });
            } else if (e.key === "Enter" && hits[activeIdx]) {
              e.preventDefault();
              choose(hits[activeIdx]);
            }
          }}
        />
      )}

      <div
        className="co-session-pop-filters"
        onMouseDown={(e) => {
          if (mode === "at" && !(e.target as HTMLElement).closest('[role="switch"]')) {
            e.preventDefault();
          }
        }}
      >
        <div className="co-session-pop-scope" role="group" aria-label="会话范围">
          <Button
            size="xs"
            variant={!allProjects ? "subtle" : "ghost"}
            onClick={() => {
              setAllProjects(false);
              if (mode === "at") onFocusInput?.();
            }}
          >
            当前项目
          </Button>
          <Button
            size="xs"
            variant={allProjects ? "subtle" : "ghost"}
            onClick={() => {
              setAllProjects(true);
              if (mode === "at") onFocusInput?.();
            }}
          >
            全部项目
          </Button>
        </div>
        <div className="co-session-pop-archive">
          <span>含归档</span>
          <Switch
            aria-label="包含已归档会话"
            checked={includeArchived}
            onChange={(v) => {
              setIncludeArchived(v);
              if (mode === "at") onFocusInput?.();
            }}
          />
        </div>
      </div>

      {failed && <div className="wb-mention-note" role="alert">
        会话列表加载失败
        <Button size="xs" aria-label="重试会话查询" onClick={() => {
          setRetry(n => n + 1);
          if (mode === "at") onFocusInput?.();
        }}>重试</Button>
      </div>}
      {!failed && atLimit && <div className="wb-mention-note" role="status">已引用 8 个会话，移除后可继续添加</div>}
      <div
        className="co-session-list"
        ref={listRef}
        id={listId}
        role="listbox"
        aria-multiselectable="true"
        aria-label="可引用的会话列表"
        aria-busy={loading}
        onMouseDown={(e) => {
          if (mode === "at") e.preventDefault();
        }}
      >
        {loading && <small className="co-file-empty">正在加载会话…</small>}
        {!loading && !failed && !hits.length && <small className="co-file-empty">未找到可引用的其他会话</small>}
        {!loading && hits.length > 0 && (!legacyRoom() ? (
          <MentionOptions id={listId} active={activeIdx} hover={onActiveIdxChange} pick={i => choose(hits[i])}
            rows={hits.map(item => {
              const picked = isSelected(item);
              return { key: item.kind + ":" + item.id, title: item.title, summary: item.summary_hint,
                project: allProjects ? item.project_name : "", archived: item.archived,
                chosen: picked, disabled: atLimit && !picked, group: item.kind === "collaboration" };
            })} />
        ) : hits.map((item, i) => {
            const picked = isSelected(item);
            return (
              <Button
                key={`${item.kind}:${item.id}`}
                block
                size="sm"
                className={"co-session-opt" + (activeIdx === i ? " is-active" : "")}
                variant="ghost"
                role="option"
                id={listId + "-" + i}
                tabIndex={-1}
                aria-selected={picked}
                aria-disabled={atLimit && !picked}
                onMouseEnter={() => onActiveIdxChange(i)}
                onClick={() => choose(item)}
              >
                <span className="co-session-opt-icon" aria-hidden>
                  {icon(item.kind === "collaboration" ? "team" : "message", 15)}
                </span>
                <span className="co-session-opt-main">
                  <span className="co-session-opt-title">{item.title}</span>
                  <span className="co-session-opt-meta">
                    <Badge size="xs" tone={item.kind === "collaboration" ? "info" : "neutral"}>
                      {item.summary_hint}
                    </Badge>
                    {allProjects && item.project_name && <span className="co-clip">{item.project_name}</span>}
                    {item.archived && <Badge size="xs" tone="warning">已归档</Badge>}
                  </span>
                </span>
                {picked && (
                  <span className="co-session-opt-check" aria-label="已引用">
                    {icon("check", 14)}
                  </span>
                )}
              </Button>
            );
          }))}
      </div>
      {hits.length === mentionLimit && <div className="wb-mention-note">显示前 {mentionLimit} 项，可继续输入关键词缩小范围</div>}

      <div className="co-session-pop-foot" aria-hidden>
        <span>↑↓ 选择</span>
        <span>Enter / Tab 引用</span>
        <span>Esc 关闭</span>
      </div>
    </>
  );
}
