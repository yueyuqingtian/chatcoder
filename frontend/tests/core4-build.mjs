// plan-core4-1228：测试构建与桌面产物分目录，入口只加载实际业务组件。
import {build} from "vite";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {mkdtempSync,mkdirSync,writeFileSync} from "node:fs";
const root=fileURLToPath(new URL("../",import.meta.url));
const dir=resolve(root,"../tmp/core4-1228");
mkdirSync(dir,{recursive:true});
const outDir=resolve(mkdtempSync(resolve(dir,"vue-")),"dist");
await build({configFile:resolve(root,"vite.config.ts"),build:{outDir,reportCompressedSize:false,minify:false,
  rollupOptions:{input:{qa:resolve(root,"tests/core4.html")}}}});
writeFileSync(resolve(dir,"test-dist.txt"),outDir);
