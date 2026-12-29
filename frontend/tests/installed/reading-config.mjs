/** 独立内存构建。唯一可替换的是本仓库空登记表，唯一替代是固定测试样例。 */
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { strict as assert } from "node:assert";
const folder = dirname(fileURLToPath(import.meta.url));
const client = resolve(folder, "../../../client");
const require = createRequire(join(client, "package.json"));
const { build } = require("esbuild");
const importer = join(client, "src/plugins/dsh/Configuration.tsx");
let linked = 0;
const result = await build({
  absWorkingDir: client, bundle: true, platform: "browser", target: "es2022", format: "esm", write: false,
  jsx: "automatic", minify: true, outdir: "temporary", loader: { ".css": "empty", ".svg": "dataurl" },
  nodePaths: [join(client, "node_modules")], resolveExtensions: [".tsx",".ts",".jsx",".js",".mjs",".json"],
  alias: {
    "@chatcoder/shared": resolve(client, "../packages/shared/src"),
    "vue": join(client, "node_modules/vue/dist/vue.runtime.esm-bundler.js"),
  },
  define: { "process.env.NODE_ENV": '"production"', "import.meta.hot": "false",
    "__VUE_OPTIONS_API__":"true", "__VUE_PROD_DEVTOOLS__":"false", "__VUE_PROD_HYDRATION_MISMATCH_DETAILS__":"false" },
  plugins: [{ name: "static-reading-fixture", setup(build) {
    build.onResolve({ filter: /^naive-ui$/ }, () => ({ path: join(client, "node_modules/naive-ui/es/index.mjs") }));
    build.onResolve({ filter: /^\.\/ReviewedPackages$/ }, args => {
      assert.equal(args.importer, importer);
      assert(readFileSync(join(dirname(importer),"ReviewedPackages.ts"),"utf8").includes("Object.freeze([])"));
      linked++;
      return { path: join(folder, "reading-ui.ts") };
    });
  } }],
  stdin: {
    contents: [
      'import { createRoot } from "react-dom/client";',
      'import { CordisDirectory } from "./src/plugins/settings/CordisDirectory";',
      'import { useCordisDesk } from "./src/plugins/settings/useCordisDesk";',
      'function Desk() { const source=useCordisDesk("");return <CordisDirectory source={source}/>; }',
      'const view=createRoot(document.getElementById("desk"));',
      'window.finish=()=>view.unmount();',
      'window.events=[];window.addEventListener("chapter-fixture",e=>window.events.push(e.detail));',
      'view.render(<Desk/>);',
    ].join("\n"), loader: "tsx", resolveDir: client, sourcefile: "reading-ui.tsx",
  },
});
assert.equal(linked, 1);
assert.equal(result.outputFiles.length, 1);
process.stdout.write(result.outputFiles[0].contents);
