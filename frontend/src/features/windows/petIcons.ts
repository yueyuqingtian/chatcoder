/** 宠物窗口 Lucide v1.48.0 官方图标集（1:1 复刻 client/src/pet/PetIcons.tsx，纯 SVG 内联无 React 依赖）。 */
import { h, type VNode } from "vue";

export type ActivityKind =
  | "thinking"
  | "message"
  | "read"
  | "edit"
  | "run"
  | "search"
  | "web"
  | "folder"
  | "tree"
  | "other"
  | "done"
  | "fail";

const base = (size: number, cls?: string, extra: Record<string, unknown> = {}) => ({
  width: size,
  height: size,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  "stroke-width": 2,
  "stroke-linecap": "round",
  "stroke-linejoin": "round",
  "aria-hidden": true,
  class: cls,
  ...extra,
});

export const PetIcon = {
  goSession: (size = 13, cls?: string): VNode =>
    h("svg", base(size, cls), [
      h("path", { d: "M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z" }),
    ]),
  stopRun: (size = 12, cls?: string): VNode =>
    h("svg", base(size, cls, { fill: "currentColor", stroke: "none" }), [
      h("rect", { width: 18, height: 18, x: 3, y: 3, rx: 2 }),
    ]),
  chevron: (size = 14, cls?: string): VNode =>
    h("svg", base(size, cls), [h("path", { d: "m6 9 6 6 6-6" })]),
  grip: (size = 13, cls?: string): VNode =>
    h("svg", base(size, cls, { fill: "currentColor", stroke: "none" }), [
      h("circle", { cx: 12, cy: 9, r: 1 }),
      h("circle", { cx: 19, cy: 9, r: 1 }),
      h("circle", { cx: 5, cy: 9, r: 1 }),
      h("circle", { cx: 12, cy: 15, r: 1 }),
      h("circle", { cx: 19, cy: 15, r: 1 }),
      h("circle", { cx: 5, cy: 15, r: 1 }),
    ]),
  resize: (size = 12, cls?: string): VNode =>
    h("svg", base(size, cls), [
      h("path", { d: "M19 13v6h-6" }),
      h("path", { d: "M5 11V5h6" }),
      h("path", { d: "m5 5 14 14" }),
    ]),
  ask: (size = 13, cls?: string): VNode =>
    h("svg", base(size, cls), [
      h("circle", { cx: 12, cy: 12, r: 10 }),
      h("path", { d: "M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" }),
      h("path", { d: "M12 17h.01" }),
    ]),
  hide: (size = 13, cls?: string): VNode =>
    h("svg", base(size, cls), [
      h("path", { d: "M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49" }),
      h("path", { d: "M14.084 14.158a3 3 0 0 1-4.242-4.242" }),
      h("path", { d: "M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143" }),
      h("path", { d: "m2 2 20 20" }),
    ]),
  settings: (size = 13, cls?: string): VNode =>
    h("svg", base(size, cls), [
      h("path", { d: "M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915" }),
      h("circle", { cx: 12, cy: 12, r: 3 }),
    ]),
  activity: (kind: ActivityKind, size = 13, cls?: string): VNode => {
    switch (kind) {
      case "thinking":
        return h("svg", base(size, cls), [
          h("path", { d: "M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a1 1 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z" }),
          h("path", { d: "M20 2v4" }),
          h("path", { d: "M22 4h-4" }),
          h("circle", { cx: 4, cy: 20, r: 2 }),
        ]);
      case "message":
        return h("svg", base(size, cls), [
          h("path", { d: "M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092 10 10 0 1 0-4.777-4.719" }),
        ]);
      case "read":
        return h("svg", base(size, cls), [
          h("path", { d: "M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z" }),
          h("path", { d: "M14 2v5a1 1 0 0 0 1 1h5" }),
          h("path", { d: "M10 9H8" }),
          h("path", { d: "M16 13H8" }),
          h("path", { d: "M16 17H8" }),
        ]);
      case "edit":
        return h("svg", base(size, cls), [
          h("path", { d: "M12.659 22H18a2 2 0 0 0 2-2V8a2.4 2.4 0 0 0-.706-1.706l-3.588-3.588A2.4 2.4 0 0 0 14 2H6a2 2 0 0 0-2 2v9.34" }),
          h("path", { d: "M14 2v5a1 1 0 0 0 1 1h5" }),
          h("path", { d: "M10.378 12.622a1 1 0 0 1 3 3.003L8.36 20.637a2 2 0 0 1-.854.506l-2.867.837a.5.5 0 0 1-.62-.62l.836-2.869a2 2 0 0 1 .506-.853z" }),
        ]);
      case "run":
        return h("svg", base(size, cls), [
          h("path", { d: "m7 11 2-2-2-2" }),
          h("path", { d: "M11 13h4" }),
          h("rect", { width: 18, height: 18, x: 3, y: 3, rx: 2, ry: 2 }),
        ]);
      case "search":
        return h("svg", base(size, cls), [
          h("path", { d: "m21 21-4.34-4.34" }),
          h("circle", { cx: 11, cy: 11, r: 8 }),
        ]);
      case "web":
        return h("svg", base(size, cls), [
          h("circle", { cx: 12, cy: 12, r: 10 }),
          h("path", { d: "M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" }),
          h("path", { d: "M2 12h20" }),
        ]);
      case "folder":
        return h("svg", base(size, cls), [
          h("path", { d: "m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2" }),
        ]);
      case "tree":
        return h("svg", base(size, cls), [
          h("path", { d: "M8 5h13" }),
          h("path", { d: "M13 12h8" }),
          h("path", { d: "M13 19h8" }),
          h("path", { d: "M3 10a2 2 0 0 0 2 2h3" }),
          h("path", { d: "M3 5v12a2 2 0 0 0 2 2h3" }),
        ]);
      case "done":
        return h("svg", base(size, cls), [h("path", { d: "M20 6 9 17l-5-5" })]);
      case "fail":
        return h("svg", base(size, cls), [
          h("circle", { cx: 12, cy: 12, r: 10 }),
          h("line", { x1: 12, x2: 12, y1: 8, y2: 12 }),
          h("line", { x1: 12, x2: 12.01, y1: 16, y2: 16 }),
        ]);
      default:
        return h("svg", base(size, cls), [
          h("path", { d: "M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.106-3.105c.32-.322.863-.22.983.218a6 6 0 0 1-8.259 7.057l-7.91 7.91a1 1 0 0 1-2.999-3l7.91-7.91a6 6 0 0 1 7.057-8.259c.438.12.54.662.219.984z" }),
        ]);
    }
  },
};
