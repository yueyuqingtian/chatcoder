/**
 * 文件和标签的右键菜单以窗口坐标为锚点，不取虚拟行节点位置。
 * 为指针选空间较大的一边，扣掉气泡间距和保护边，长菜单在自身内部滚动。
 */
export function pointMenuBounds(point: { x: number; y: number }, width: number, height: number) {
  const pad = 8;
  const fit = (n: number, size: number) => Math.min(Math.max(n, pad), Math.max(pad, size - pad));
  const x = fit(point.x, width), y = fit(point.y, height);
  const above = y > height - y;
  const room = Math.max(0, (above ? y : height - y) - pad);
  return {
    x, y, room,
    placement: above ? "top-start" as const : "bottom-start" as const,
    geometryKey: [x, y, width, height].join(":"),
  };
}
