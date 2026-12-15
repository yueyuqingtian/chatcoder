const path = require("node:path");

// plan-20261213-appearance：旧版样式有上千处绝对字号，逐页替换易漏且会造成大面积无关差异。
// 只处理工作台自己的 CSS 声明，不缩放盒子、间距、图标、第三方编辑器及文档内容。
const styles = path.join(__dirname, "src", "styles");
const sizes = new Map([
  [11, "xs"], [12, "sm"], [13, "label"], [14, "md"], [15, "lg"], [24, "page"],
]);

module.exports = {
  plugins: [{
    postcssPlugin: "chatcoder-ui-typography",
    Declaration: {
      "font-size"(decl) {
        const file = decl.source?.input.file;
        if (!file || path.relative(styles, path.dirname(file)) !== "") return;
        const match = /^(\d+(?:\.\d+)?)px$/.exec(decl.value);
        if (!match) return;
        const px = Number(match[1]);
        if (px < 9) return;
        const token = sizes.get(px);
        decl.value = token
          ? `var(--fs-${token}, ${px}px)`
          : `max(9px, calc(var(--ui-font-size, 14px) * ${px} / 14))`;
      },
    },
  }],
};
