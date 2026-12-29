import { useEffect, useMemo, useState } from "react";
import { createRoleFilter, rolePageSize } from "../../../../frontend/src/core/roleText";
import { Button, Input } from "../ui";
import type { CollabRole } from "./model";

/** 兼容入口独立渲染，不依赖 Vue 子页能否加载。筛选与普通版共用字段上限。 */
export function useLegacyRolePage(rows: CollabRole[]) {
  const [filter] = useState(() => createRoleFilter<CollabRole>(role => role));
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const matches = useMemo(() => filter(rows, query), [filter, rows, query]);
  const pages = Math.max(1, Math.ceil(matches.length / rolePageSize));
  const current = Math.min(page, pages);
  useEffect(() => { setPage(p => Math.min(p, pages)); }, [pages]);
  const offset = (current - 1) * rolePageSize;
  const controls = rows.length > rolePageSize || query ? (
    <div className="co-legacy-finder" role="search" aria-label="查找角色">
      <Input aria-label="搜索角色" value={query} placeholder="按名称、定位或职责查找"
        onChange={e => { setQuery(e.target.value); setPage(1); }} />
      <small role="status">{matches.length ? matches.length + " 个角色" +
        (pages > 1 ? " · " + current + " / " + pages + " 页" : "") : "没有匹配的角色"}</small>
      {pages > 1 && <div>
        <Button size="xs" aria-label="角色上一页" disabled={current <= 1} onClick={() => setPage(current - 1)}>上一页</Button>
        <Button size="xs" aria-label="角色下一页" disabled={current >= pages} onClick={() => setPage(current + 1)}>下一页</Button>
      </div>}
    </div>
  ) : null;
  return { controls, visible: matches.slice(offset, offset + rolePageSize) };
}
