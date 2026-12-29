/** plan-20261216-letterpress：这里的线稿只解释当前页面，不假装有任务、图表数据或可点击的空卡片。 */
import { h } from "vue";

export const plates = {
  schedule: [
    "M18 12h41v33H18ZM18 21h41M28 8v8m21-8v8M26 28h7m-7 7h7",
    "M43 34a12 12 0 1 0 24 0 12 12 0 0 0-24 0Zm12-7v7l5 3",
  ],
  archive: [
    "M20 21v25h44V21M16 14h52v8H16ZM33 29h18v6H33Z",
    "M26 14V8h14l4 3h14v3M37 32h10",
  ],
  worktrees: [
    "M18 42h14a8 8 0 0 0 8-8V17a6 6 0 0 1 6-6h13M40 23a6 6 0 0 0 6 6h13",
    "M10 38h8v8h-8ZM59 7h9v8h-9ZM59 25h9v8h-9Z",
  ],
  index: [
    "M23 41h-7V10h35v6M23 42V16h35v25ZM29 24h15m-15 6h9",
    "M46 34a9 9 0 1 0 18 0 9 9 0 0 0-18 0Zm16 6 8 8",
  ],
  rules: [
    "M20 8h28l11 11v26H20ZM48 8v11h11M27 18h12m-12 8h18m-18 8h8",
    "m43 39 5-9L62 16l5 5-14 14ZM58 20l5 5",
  ],
  memory: [
    "M41 16q-11-9-29-5v30q17-4 29 5 12-9 29-5V11q-18-4-29 5v30M19 20h11m-11 6h15m-15 6h13",
    "M50 13V6h11v22l-5-5-6 5Z",
  ],
  usage: [
    "M17 9h42v36H17ZM17 18h42m-35 7h9m-9 7h13M25 6v6m26-6v6",
    "M45 34h21m-6-5 6 5-6 5",
  ],
  search: [
    "M14 12h26M14 20h19M14 28h16M14 36h20",
    "M39 27a12 12 0 1 0 24 0 12 12 0 0 0-24 0Zm21 8 10 10",
  ],
  extensions: [
    "M14 14h17l5 6h21v24H14ZM20 26h31m-31 6h13m-13 6h20",
    "M49 8h15v16H49Zm4 8h7m-3.5-4v8",
  ],
  diagnosis: [
    "M12 14a4 4 0 0 1 4-4h51a4 4 0 0 1 4 4v26a4 4 0 0 1-4 4H16a4 4 0 0 1-4-4ZM12 18h59M19 14h1m5 0h1",
    "M19 31h12l5-9 7 16 5-10 3 3h11",
  ],
} as const;

export type Plate = keyof typeof plates;
export function engraving(kind: Plate) {
  const [base, mark] = plates[kind];
  return h("svg", {
    class: "print-engraving", width: 82, height: 54, viewBox: "0 0 82 54",
    stroke: "currentColor", fill: "none", "stroke-linecap": "round", "stroke-linejoin": "round",
    "stroke-width": 1.65, "aria-hidden": "true", focusable: "false",
  }, [
    h("path", { d: "M5 48H75", opacity: .22 }),
    h("path", { d: "M7 18v-5m-2.5 2.5h5M73 38v-5m-2.5 2.5h5", opacity: .46 }),
    h("path", { d: base, opacity: .65, fill: "var(--print-surface)" }),
    h("path", { d: mark, class: "print-engraved", pathLength: 1, "stroke-width": 2 }),
  ]);
}

export function guide(kind: Plate, label: string, detail: string, status = false) {
  return h("div", {
    class: "print-guide", "data-plate": kind,
    role: status ? "status" : undefined,
  }, [
    engraving(kind),
    h("div", [
      h("p", { class: kind === "schedule" ? "wa-none" : undefined }, label),
      h("small", detail),
    ]),
  ]);
}
