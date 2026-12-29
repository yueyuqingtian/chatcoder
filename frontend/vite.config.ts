import { defineConfig, loadConfigFromFile, mergeConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import { fileURLToPath } from "node:url";

export default defineConfig(async env => {
  // plan-20261217-kernel：复用三入口、Worker 与运行图检查，避免开发和封包各走一份依赖规则。
  const file = fileURLToPath(new URL("../client/vite.native.config.ts", import.meta.url));
  const base = await loadConfigFromFile(env, file);
  if (!base) throw Error("无法加载工作台构建规则");
  return mergeConfig(base.config, {
    resolve: { alias: [
      { find: /^semver\/functions\/satisfies$/, replacement: fileURLToPath(new URL("./node_modules/semver/functions/satisfies.js",import.meta.url)) },
      { find: /^@mermaid$/, replacement: fileURLToPath(new URL("../client/node_modules/mermaid/dist/mermaid.esm.min.mjs",import.meta.url)) },
    ] },
    plugins: [vue({ template: { compilerOptions: { isCustomElement: tag => tag === "webview" } } })],
    server: { host: "127.0.0.1", fs: { allow: [fileURLToPath(new URL("../", import.meta.url))] } },
    build: { outDir: "build/dist" },
  });
});
