import { h, type VNode } from "vue";

export type BrandApp = "explorer" | "vscode" | "idea" | "terminal";

/** plan-fix19-24：统一复用中间面板右上角与变更卡「打开」菜单的彩色品牌图标。 */
export function renderBrandIcon(target: BrandApp, size = 16): VNode {
  if (target === "explorer") {
    return h(
      "svg",
      { width: size, height: size, viewBox: "0 0 24 24", fill: "none", "aria-hidden": "true", focusable: "false" },
      [
        h("path", {
          fill: "#F5BA31",
          d: "M2.5 7C2.5 5.6 3.6 4.5 5 4.5H9.5L12 7.5H19C20.4 7.5 21.5 8.6 21.5 10V18C21.5 19.4 20.4 20.5 19 20.5H5C3.6 20.5 2.5 19.4 2.5 18V7Z",
        }),
        h("path", {
          fill: "#F8D147",
          d: "M2.5 10.5C2.5 9.5 3.3 8.7 4.3 8.7H19.7C20.7 8.7 21.5 9.5 21.5 10.5V18C21.5 19.4 20.4 20.5 19 20.5H5C3.6 20.5 2.5 19.4 2.5 18V10.5Z",
        }),
        h("path", {
          fill: "#0078D4",
          "fill-opacity": "0.88",
          d: "M2 13H22V17.5C22 18.9 20.9 20 19.5 20H4.5C3.1 20 2 18.9 2 17.5V13Z",
        }),
      ],
    );
  }
  if (target === "vscode") {
    return h(
      "svg",
      { width: size, height: size, viewBox: "0 0 24 24", fill: "none", "aria-hidden": "true", focusable: "false" },
      [
        h("path", {
          fill: "#0066B8",
          d: "M17.5 2.5L7.5 10.2L3.8 7.3C3.3 6.9 2.5 7.2 2.5 7.8V16.2C2.5 16.8 3.3 17.1 3.8 16.7L7.5 13.8L17.5 21.5C18.2 22 19.2 21.6 19.4 20.7L21.8 4.3C22 3.4 21.1 2.7 20.3 3L17.5 2.5Z",
        }),
        h("path", {
          fill: "#1F9CF0",
          d: "M17.5 2.5L13.5 12L17.5 21.5L21.5 19.5V4.5L17.5 2.5Z",
        }),
        h("path", {
          fill: "#0065A9",
          d: "M3.8 7.3L13.8 15.5L17.5 12.5L7.5 4.8L3.8 7.3Z",
        }),
      ],
    );
  }
  if (target === "idea") {
    return h(
      "svg",
      { width: size, height: size, viewBox: "0 0 24 24", fill: "none", "aria-hidden": "true", focusable: "false" },
      [
        h("rect", { x: 2, y: 2, width: 20, height: 20, rx: 4, fill: "#21D789" }),
        h("path", {
          fill: "#000000",
          d: "M18 2H6C3.8 2 2 3.8 2 6V18C2 20.2 3.8 22 6 22H18C20.2 22 22 20.2 22 18V6C22 3.8 20.2 2 18 2Z",
        }),
        h("path", { fill: "#FE2857", d: "M4 18.5L8.5 15L6 20H4V18.5Z" }),
        h("path", { fill: "#007ACC", d: "M14 4L20 8L16.5 12L12 9L14 4Z" }),
        h("path", { fill: "#FC801D", d: "M20 18L15 20L13 16L18 14L20 18Z" }),
        h("path", { fill: "#36D468", d: "M4 6L9 4L11 8L6 10L4 6Z" }),
        h("rect", { x: 4.5, y: 4.5, width: 15, height: 15, rx: 3.2, fill: "#000000", "fill-opacity": "0.88" }),
        h("text", { x: 6, y: 14, fill: "#FFFFFF", "font-size": 7.5, "font-weight": 900, "font-family": "sans-serif" }, "IJ"),
        h("rect", { x: 6, y: 15.5, width: 7, height: 1.5, fill: "#FFFFFF" }),
      ],
    );
  }
  return h(
    "svg",
    { width: size, height: size, viewBox: "0 0 24 24", fill: "none", "aria-hidden": "true", focusable: "false" },
    [
      h("rect", { x: 2, y: 3, width: 20, height: 18, rx: 3, fill: "#1C1C1C", stroke: "#4F4F4F", "stroke-width": 1 }),
      h("path", {
        d: "M6 8L10 12L6 16",
        stroke: "#4CC2FF",
        "stroke-width": 2,
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      }),
      h("line", { x1: 12, y1: 16, x2: 17, y2: 16, stroke: "#FFFFFF", "stroke-width": 2, "stroke-linecap": "round" }),
    ],
  );
}
