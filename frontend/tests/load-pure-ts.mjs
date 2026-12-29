import {readFileSync} from "node:fs";
import {createRequire} from "node:module";

// Node 22.10 还不默认识别 .ts。沿用 Vite 自带的 esbuild；只加载纯函数，不替换产品模块或修改源码。
// 非类型导入留给真实入口验证：测试若引入此类依赖，全新模块应改走独立构建，而非伪造依赖。
const {transformSync}=createRequire(import.meta.resolve("vite"))("esbuild");
export async function loadPureTS(relative){
  if(!/^[\w-]+\/[\w-]+\.ts$/.test(relative))throw new Error("Expected a pure src/ module");
  const file=new URL("../src/"+relative,import.meta.url);
  const result=transformSync(readFileSync(file,"utf8"),{sourcefile:relative,loader:"ts",format:"esm",target:"es2022",sourcemap:"inline"});
  return import("data:text/javascript;base64,"+Buffer.from(result.code).toString("base64"));
}
