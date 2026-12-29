/** 旧壳保持原生组合框和按钮，检索、快捷键和选中状态与 Vue 体共用。 */
import { Button } from "./ui";
import type { Palette, Tab } from "../../../frontend/src/commands/Palette";
import {
  IconFileText, IconFolderOpen, IconLayers, IconMessageSquare, IconPanelLeft,
  IconPlus, IconSearch, IconSettings, IconTerminal, IconZap,
} from "./icons";

const commandGlyph = {
  chat: IconMessageSquare, new: IconPlus, project: IconFolderOpen, settings: IconSettings,
  sidebar: IconPanelLeft, terminal: IconTerminal, slash: IconZap, file: IconFileText, all: IconLayers,
};

function highlight(text: string, q: string) {
  if (!q) return text;
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark>{text.slice(idx, idx + q.length)}</mark>
      {text.slice(idx + q.length)}
    </>
  );
}

export function ClassicPalette({ view: v }: { view: Palette }) {
  const tabs: Tab[] = ["all","action","task","file"];
  const picture = { all:IconLayers, action:IconZap, task:IconMessageSquare, file:IconFileText };
  const optionId = (i: number) => v.listId + "-option-" + i;
  const word = v.query.trim();
  let index = 0;
  return (
    <>
      <div className="cmd-center-input-wrap">
        <IconSearch size={15} />
        <input ref={v.bind} className="cmd-center-input" role="combobox" aria-label={v.placeholder}
          aria-autocomplete="list" aria-controls={v.listId} aria-expanded="true"
          aria-activedescendant={v.count ? optionId(v.selected) : undefined}
          placeholder={v.placeholder} value={v.query}
          onChange={e => v.change(e.target.value)} onKeyDown={e => v.key(e.nativeEvent)} />
      </div>
      <div className="cmd-center-tabs" role="group" aria-label={v.en ? "Filter results" : "筛选结果"}>
        {tabs.map(tab => {
          const Icon = picture[tab];
          return <Button key={tab} variant="ghost" size="sm" aria-pressed={v.tab === tab}
            onClick={() => v.switchTo(tab)}><Icon size={12} />{v.tabs[tab]}</Button>;
        })}
      </div>
      <div ref={v.bindList} id={v.listId} className="cmd-center-list" role="listbox"
        aria-label={v.en ? "Results" : "搜索结果"} aria-busy={v.busy}>
        {v.count ? v.groups.map((g,i) => (
          <div className="cmd-center-group" key={i}>
            <div className="cmd-center-group-title">{g.title}</div>
            {g.items.map(item => {
              const Icon = commandGlyph[item.icon];
              const idx = index++;
              const chosen = v.selected === idx;
              return <div key={idx} id={optionId(idx)} role="option" aria-selected={chosen}
                className={"cmd-center-item" + (chosen ? " active" : "")}
                onMouseMove={() => { if (!chosen) v.hover(idx); }}
                onMouseDown={e => e.preventDefault()} onClick={() => v.choose(idx)}>
                <span className="cmd-center-item-icon"><Icon size={14} /></span>
                {item.icon === "file" ? (
                  <span className="cmd-center-item-label is-file">
                    <span className="cmd-center-file-name">{highlight(item.label,word)}</span>
                    {item.dir && <span className="cmd-center-file-dir">{highlight(item.dir,word)}</span>}
                  </span>
                ) : <span className="cmd-center-item-label">{highlight(item.label,word)}</span>}
                {item.hint && <span className="cmd-center-item-hint">{item.hint}</span>}
              </div>;
            })}
          </div>
        )) : (
          <div className="cmd-center-empty" role={v.busy ? "status" : v.failed ? "alert" : undefined}>{v.empty}</div>
        )}
      </div>
      <div className="cmd-center-footer" aria-hidden="true">
        <span>↑ ↓ {v.en ? "Navigate" : "选择"}</span>
        <span>Enter {v.en ? "Open" : "打开"}</span>
        <span>Esc {v.en ? "Close" : "关闭"}</span>
      </div>
    </>
  );
}
