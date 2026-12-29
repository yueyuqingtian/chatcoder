/** plan-20261216：协作时间线和旧壳保留原 hook 接口，和 Vue 主会话共用同一宽度、预览与回收策略。 */
import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useUiStore } from "../../store/ui";
import { observeColumn, UNMEASURED, type ContentColumnHandle } from "../../../../frontend/src/core/columnLayout";
export { CONTENT_WIDTH_PREVIEW_EVENT, type ContentColumnHandle } from "../../../../frontend/src/core/columnLayout";

export function useContentColumnGeometry(
  hostRef: RefObject<HTMLElement | null>,
  clearance = 0,
): ContentColumnHandle {
  const preferred = useUiStore(s => s.contentMaxWidth);
  const [fit, setFit] = useState(UNMEASURED);
  const column = useRef<ReturnType<typeof observeColumn>>();
  const initial = useRef({ preferred, clearance });
  initial.current = { preferred, clearance };
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const { preferred, clearance } = initial.current;
    const mounted = observeColumn(host, preferred, clearance, setFit);
    column.current = mounted;
    return () => { mounted.dispose(); column.current = undefined; };
  }, [hostRef]);
  useLayoutEffect(() => { column.current?.prefer(preferred); }, [preferred]);
  useLayoutEffect(() => { column.current?.reserve(clearance); }, [clearance]);
  return fit;
}
