import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import dns from "node:dns";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

// plan-20261105-file-review：PDF 字体、字库与解码器随应用离线打包，禁止依赖 CDN。
function pdfAssets(): Plugin {
  const assets = new Map<string, Uint8Array>();
  for (const dir of ["cmaps", "standard_fonts", "wasm"]) {
    const root = new URL(`./node_modules/pdfjs-dist/${dir}/`, import.meta.url);
    for (const name of readdirSync(root)) {
      if (/\.(bcmap|pfb|ttf|wasm|js)$/.test(name) || /^LICENSE/.test(name)) assets.set(`${dir}/${name}`, readFileSync(fileURLToPath(new URL(name, root))));
    }
  }
  return { name: "local-pdf-assets",
    configureServer(server) { server.middlewares.use((req, res, next) => {
      const key = req.url?.split("?")[0].replace(/^\/pdf-assets\//, "");
      const data = key && assets.get(key);
      if (!data) { next(); return; }
      res.setHeader("Content-Type", key.endsWith(".wasm") ? "application/wasm" : "application/octet-stream");
      res.end(data);
    }); },
    generateBundle() { assets.forEach((source, name) => this.emitFile({ type: "asset", fileName: `pdf-assets/${name}`, source })); },
  };
}

// Node.js 18+ 默认使用 internalConnectMultiple，会同时尝试 IPv6(::1) 和 IPv4(127.0.0.1)。
// http-proxy 库底层用 net.connect，dns.setDefaultResultOrder 对它无效。
// 改用 verbatim 模式，让 DNS 返回原始顺序，配合后端监听双栈避免 ECONNREFUSED。
dns.setDefaultResultOrder("ipv4first");

// plan-20261017-frontend-polish：沙箱验证环境用 CHATCODER_BACKEND 指向独立后端（默认仍是本机 8000）。
const backendTarget = process.env.CHATCODER_BACKEND || "http://localhost:8000";
const backendWsTarget = backendTarget.replace(/^http/, "ws");

export default defineConfig({
  plugins: [react(), tailwindcss(), pdfAssets()],
  // plan-20261212-1：Naive UI 使用预编译渲染函数，桌面端无需 Vue 调试和服务端水合诊断。
  define: {
    __VUE_OPTIONS_API__: true,
    __VUE_PROD_DEVTOOLS__: false,
    __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: false,
  },
  // 桌面版用 file:// 加载,必须用相对路径,否则资源找不到导致黑屏
  base: "./",
  // plan-73-323：宠物窗口作为第二个 HTML 入口（独立置顶浮窗）——
  // 与主窗共享构建流程、产出独立 chunk，不增加主窗包体积。
  build: {
    rollupOptions: {
      input: {
        main: "index.html",
        pet: "pet.html",
        // 微应用独立窗口的外壳页（内置微应用的 webview 承载 + 全屏按钮）。
        // 与 pet 同一种做法：独立 HTML 入口 → 独立 chunk，不增加主窗包体积。
        microapp: "microapp.html",
        ...(process.env.CHATCODER_PERF_FIXTURE === "1" ? { performance: "performance.html" } : {}),
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: backendTarget,
        changeOrigin: true,
        // 绕过 http-proxy 的 DNS 解析问题：用 configure 钩子强制 agent 走 IPv4
        configure: (proxy) => {
          proxy.on("error", (err) => {
            console.error("[vite proxy]", err.message);
          });
        },
      },
      "/ws": {
        target: backendWsTarget,
        ws: true,
      },
    },
  },
  resolve: {
    alias: [
      { find: "@", replacement: "/src" },
      { find: /^@chatcoder\/shared$/, replacement: "/../packages/shared/src/index.ts" },
      { find: /^@chatcoder\/shared\/(.+)$/, replacement: "/../packages/shared/src/$1" },
    ],
  },
});
