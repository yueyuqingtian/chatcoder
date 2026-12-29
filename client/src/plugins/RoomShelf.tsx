import { useState, useSyncExternalStore } from "react";
import { h } from "vue";
import { installGroup } from "../../../frontend/src/core/plugins";
import { directoryWindow } from "../../../frontend/src/core/roomDirectory";
import { ShelfMatches, ShelfPages, type ShelfPager, type ShelfRow } from "../../../frontend/src/room-roles/Shelf";
import { Button } from "../components/ui";
import { legacyRoom, RoomWithLogos, roomNode } from "./RoomRolesBridge";

const panels = installGroup("workbench.collaboration.directory", { matches: ShelfMatches, pages: ShelfPages });
if (import.meta.hot) import.meta.hot.dispose(panels.dispose);

export function DirectoryPages(nav: ShelfPager) {
  useSyncExternalStore(panels.subscribe, panels.version);
  if (nav.pages <= 1) return null;
  if (legacyRoom()) {
    const { page, pages, jump, scope, label } = nav;
    return <nav className="wb-shelf-pages" aria-label={scope + "翻页"}>
      <Button size="xs" aria-label={"上一页" + label} disabled={page <= 1} onClick={() => jump(page - 1)}>上一页</Button>
      <span role="status">{page} / {pages}</span>
      <Button size="xs" aria-label={"下一页" + label} disabled={page >= pages} onClick={() => jump(page + 1)}>下一页</Button>
    </nav>;
  }
  const Page = panels.get("pages") ?? ShelfPages;
  return roomNode(() => h(Page, { nav }));
}

type Matches = { id: string; active: number; start: number; count: number; rows: ShelfRow[] };
export function DirectoryMatches(model: Matches) {
  useSyncExternalStore(panels.subscribe, panels.version);
  const List = panels.get("matches") ?? ShelfMatches;
  return <RoomWithLogos render={logos => h(List, { model, logos })} />;
}

/** 只保存当前视图的手动翻页。切换会话、过滤方式或项目时优先露出当前会话。 */
export function useDirectoryPages(scope: string) {
  const [cursor, setCursor] = useState({ scope, pages: {} as Record<string, number> });
  const pages = cursor.scope === scope ? cursor.pages : {};
  return <T extends { id: number },>(
    key: string, label: string, rows: readonly T[], size: number, current: number | null | undefined, title = label,
  ) => {
    const page = directoryWindow(rows, size, current, pages[key]);
    const jump = (next: number) => setCursor(prev => ({
      scope, pages: { ...(prev.scope === scope ? prev.pages : {}), [key]: next },
    }));
    const pager = page.pages > 1 && <DirectoryPages label={label} scope={title} jump={jump}
      page={page.page} pages={page.pages} count={page.count} />;
    return { ...page, pager };
  };
}
