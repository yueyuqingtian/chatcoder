import { useLayoutEffect, useState, type RefObject } from "react";
import { Button } from "../components/ui";
import { legacyRoom } from "./RoomRolesBridge";
import { RoomPageButtons } from "./RoomWorkbench";
import type { PageNav } from "../../../frontend/src/room-roles/WorkbenchPager";

function Pager(nav: PageNav) {
  if (!legacyRoom()) return <RoomPageButtons nav={nav} />;
  const { label, page, pages, count, jump } = nav;
  return <nav className="co-row co-between" aria-label={label + "翻页"}>
    <Button size="xs" disabled={page <= 1} aria-label={"上一页" + label} onClick={() => jump(page - 1)}>上一页</Button>
    <small role="status">{page} / {pages} · {count} 条</small>
    <Button size="xs" disabled={page >= pages} aria-label={"下一页" + label} onClick={() => jump(page + 1)}>下一页</Button>
  </nav>;
}

export function useRoomPage<T>(
  label: PageNav["label"], rows: T[], size: number, filter: string, scroller: RefObject<HTMLDivElement>, active: boolean,
) {
  const [cursor, setCursor] = useState({ filter, page: 1 });
  const count = rows.length;
  const pages = Math.max(1, Math.ceil(count / size));
  const page = cursor.filter === filter ? Math.min(cursor.page, pages) : 1;
  useLayoutEffect(() => {
    if (!active || (cursor.filter === filter && cursor.page === page)) return;
    if (scroller.current) scroller.current.scrollTop = 0;
    setCursor({ filter, page });
  }, [active, cursor, filter, page, scroller]);
  const jump = (next: number) => {
    if (next < 1 || next > pages) return;
    setCursor({ filter, page: next });
    if (scroller.current) scroller.current.scrollTop = 0;
  };
  const nav = pages > 1 ? { label, page, pages, count, jump } : undefined;
  return {
    items: rows.slice((page - 1) * size, page * size),
    nav,
    pager: nav && <Pager {...nav} />,
  };
}
