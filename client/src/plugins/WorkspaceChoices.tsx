/** 首页两个选择入口共用一组项目动作。列表元素在浮层真正挂载后才创建。 */
import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { h } from "vue";
import { installGroup } from "../../../frontend/src/core/plugins";
import { WorkspaceChoices, revealProject } from "../../../frontend/src/plugins/workspaceChoices";
import type { ProjectOut } from "../api/client";
import { IconCheck } from "../components/icons";
import { ProjectIcon } from "../components/project/ProjectIcon";
import { NaiveHost } from "../components/ui/NaiveHost";
import { projectGlyph, projectColorVar } from "./rowGlyph";

const choices = installGroup("workbench.workspace-choices", { results: WorkspaceChoices });
if (import.meta.hot) import.meta.hot.dispose(choices.dispose);
const native = typeof location !== "undefined" && new URLSearchParams(location.search).get("legacy") !== "1";

type Props = {
  listId: string; label: string; items: ProjectOut[]; selected: number | null; active: number;
  height: number; keyboard: boolean; geometry: string;
  name(p: ProjectOut): string; point(i: number): void; pick(p: ProjectOut): void;
};

export function WorkspaceChoicesPort({ name, point, pick, ...model }: Props) {
  useSyncExternalStore(choices.subscribe, choices.version, choices.version);
  const View = native && choices.get("results");
  const list = useRef<HTMLDivElement>(null);
  const { listId, label, items, selected, active, keyboard, geometry, height } = model;
  useLayoutEffect(() => {
    if (!View && keyboard) revealProject(list.current, active);
  }, [View, keyboard, active, items, geometry]);
  if (View) {
    const events = {
      display(i: number) {
        const p = items[i];
        return { name: name(p), icon: projectGlyph(p.icon, 16), color: projectColorVar(p.color) };
      },
      point,
      pick(i: number) { const p = items[i]; if (p) pick(p); },
    };
    return <NaiveHost className="wb-pass" node={h(View, { model, events })} />;
  }
  return <div id={listId} ref={list} className="pop-scroll" role="listbox" aria-label={label} style={{ maxHeight: height }}>
    {items.map((p, i) => (
      <button key={p.id} type="button" role="option" tabIndex={-1} id={listId + "-" + p.id}
        aria-label={name(p) + " · " + p.path} aria-selected={p.id === selected}
        aria-posinset={i + 1} aria-setsize={items.length}
        className={"pop-item" + (i === active ? " is-hl" : "") + (p.id === selected ? " is-selected" : "")}
        onPointerMove={() => { if (i !== active) point(i); }} onClick={() => pick(p)}>
        <span className="pop-item-icon"><ProjectIcon icon={p.icon} color={p.color} size={16} /></span>
        <span className="pop-item-main">
          <span className="pop-item-title">{name(p)}</span>
          <span className="pop-item-desc">{p.path}</span>
        </span>
        <span className="pop-item-end">{p.id === selected && <span className="pop-item-check"><IconCheck size={14} /></span>}</span>
      </button>
    ))}
  </div>;
}
