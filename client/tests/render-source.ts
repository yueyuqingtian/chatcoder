import { build } from "esbuild";

/** plan-20261216：使用真实 TSX 及实际 React 运行时进行无磁盘 SSR；
 * 浏览器样式与开发热重载不属于服务端字符串输出，另由压缩包实屏验证。
 */
type Entry = "src/components/chat/ThinkingTicker.tsx" | "src/components/ui/ViewportBlock.tsx";
export async function renderSource(file: Entry) {
  const compiled = await build({
    entryPoints:[file], bundle:true, format:"esm", platform:"node", packages:"external", write:false,
    loader:{".css":"empty"}, define:{"import.meta.hot":"undefined"},
    plugins:[{
      name:"same-ui-runtime",
      setup(ctx) {
        ctx.onResolve({filter:/^(react(\/jsx(-dev)?-runtime)?|vue|naive-ui)$/}, ({path}) => ({
          path:import.meta.resolve(path), external:true,
        }));
      },
    }],
  });
  const uri = "data:text/javascript;base64," + Buffer.from(compiled.outputFiles[0].contents).toString("base64");
  return import(uri);
}
