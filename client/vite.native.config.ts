/** 生产静态图只有 Vue 入口。workbench 模式只供增量联调，不允许送进桌面打包。 */
import { defineConfig,type Plugin } from "vite";
import tailwindcss from "@tailwindcss/vite";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname,resolve,relative } from "node:path";
import { readFileSync,existsSync,writeFileSync,readdirSync } from "node:fs";

const root=fileURLToPath(new URL("../frontend",import.meta.url));
const client=fileURLToPath(new URL("./",import.meta.url));
const checkout=resolve(root,"..");
const slash=(v:string)=>v.replaceAll("\\","/");
const sha=(v:string|Uint8Array)=>createHash("sha256").update(v).digest("hex");
const forbidden=/(^|\/)(?:react(?:-dom|-is|-refresh|-reconciler)?|preact|@vitejs\/plugin-react|@radix-ui\/react-[^/]*)(?:\/|$)/;
type WorkerGraph={inputs:Map<string,string>;modules:Set<string>;entries:Set<string>};
const LOCAL_MODE="chatcoder-local-user-validation";
const LOCAL_KIND="desktop-vue-local-user-validation";
const LOCAL_LARGE_SOURCE="frontend/src/native/conversation.ts";
const LOCAL_LARGE_MAX=1600;
type LocalSizes=Map<string,number>;
function sourceHash(file:string,local?:LocalSizes){
  const rel=slash(relative(checkout,file));
  if(local&&(!/^(?:frontend\/(?:src\/|(?:index|microapp|pet)\.html$)|client\/src\/|packages\/shared\/src\/)/.test(rel)
    ||rel.split("/").some(part=>!part||part==="."||part===".."||/[\\:\x00-\x1f]/.test(part))))
    throw new Error("本地候选源码不在允许的工作区目录");
  const data=readFileSync(file);
  if(/\.[cm]?[jt]s$/.test(file)){
    const lines=data.toString("utf8").replace(/\r?\n$/,"").split(/\r?\n/).length;
    if(lines>800){
      if(!local||rel!==LOCAL_LARGE_SOURCE||lines>LOCAL_LARGE_MAX)
        throw new Error("源码超过 800 行："+relative(checkout,file));
      local.set(rel,lines);
    }
  }
  return sha(data);
}
function resolveFromClient(source:string,importer:string|undefined){
  if(!importer||source.startsWith(".")||source.startsWith("/")||source.startsWith("\0")||source.includes(":"))return false;
  const inRoot=process.platform==="win32"
    ?slash(importer).toLowerCase().startsWith(slash(root).toLowerCase())
    :slash(importer).startsWith(slash(root));
  return inRoot&&!source.startsWith("@chatcoder/");
}
function workerGate(graph:WorkerGraph,local?:LocalSizes):Plugin{
  return {
    name:"chatcoder-native-worker",
    enforce:"pre",
    async resolveId(id,importer){
      if(forbidden.test(slash(id)))this.error("后台模块含旧渲染依赖");
      if(resolveFromClient(id,importer))return this.resolve(id,resolve(client,"src/main.tsx"),{skipSelf:true});
      return null;
    },
    transform(_,id){
      const file=id.replace(/\?.*$/,""),key=slash(file);
      if(forbidden.test(key)||/\.[jt]sx$/.test(key))this.error("后台模块含旧渲染依赖："+key);
      if(key.includes("\0")||!existsSync(file))return;
      if(key.includes("/node_modules/"))graph.modules.add(key.split("/node_modules/").pop()!);
      else{
        const rel=slash(relative(checkout,file));
        if(rel.startsWith("../"))this.error("后台代码不在工作区");
        graph.inputs.set(rel,sourceHash(file,local));
      }
    },
    generateBundle(_,bundle){
      for(const out of Object.values(bundle)){
        if(out.type!=="chunk")continue;
        if(out.isEntry)graph.entries.add(out.fileName);
        if(Object.keys(out.modules).some(id=>forbidden.test(slash(id))))this.error("后台产物含旧渲染依赖");
      }
    },
  };
}
function pure(partial:boolean,workers:WorkerGraph,local?:LocalSizes):Plugin{
  const inputs=new Map<string,string>();
  return {
    name:"chatcoder-vue-only",
    enforce:"pre",
    async resolveId(source,importer){
      if(forbidden.test(slash(source)))this.error("纯前端不允许 React 依赖: "+source);
      if(!resolveFromClient(source,importer))return;
      return this.resolve(source,resolve(client,"src/main.tsx"),{skipSelf:true});
    },
    transform(_code,id){
      const file=id.replace(/\?.*$/,"");
      const path=slash(file);
      if(forbidden.test(path)||/\.[jt]sx$/.test(path))this.error("纯前端图包含旧渲染依赖: "+path);
      if(!file.includes("\0")&&!path.includes("/node_modules/")&&existsSync(file)){
        const rel=slash(relative(checkout,file));
        if(rel.startsWith("../"))this.error("意外的外部应用源码");
        inputs.set(rel,sourceHash(file,local));
      }
    },
    generateBundle(){
      this.emitFile({type:"asset",fileName:"assets/KaTeX-LICENSE.txt",
        source:readFileSync(resolve(client,"node_modules/katex/LICENSE"))});
      this.emitFile({type:"asset",fileName:"assets/KaTeX-fonts.LICENSE.txt",
        source:readFileSync(resolve(root,"src/native-stream/KaTeX-fonts.LICENSE.txt"))});
      for(const dir of ["cmaps","standard_fonts","wasm"]){
        const folder=resolve(client,"node_modules/pdfjs-dist",dir);
        for(const name of readdirSync(folder))if(/\.(?:bcmap|pfb|ttf|wasm|js)$/.test(name)||name.startsWith("LICENSE")){
          this.emitFile({type:"asset",fileName:"pdf-assets/"+dir+"/"+name,source:readFileSync(resolve(folder,name))});
        }
      }
    },
    writeBundle(options,bundle){
      if(!options.dir)return;
      const modules=new Set<string>(workers.modules);
      for(const [name,digest] of workers.inputs)inputs.set(name,digest);
      if(!workers.entries.size||!workers.inputs.size)this.error("未识别独立 Worker 图");
      const chunks:Array<{file:string;sha:string;imports:string[];lazy:string[];entry:boolean}>=[];
      for(const out of Object.values(bundle)){
        if(out.type!=="chunk")continue;
        if(/__SECRET_INTERNALS_DO_NOT_USE|Symbol\.for\(["']react\.(?:transitional\.)?element|react-dom\/client|react-jsx-runtime/.test(out.code))
          this.error("产物含 React 运行时标识: "+out.fileName);
        for(const id of Object.keys(out.modules)){
          const path=slash(id).replace(/\?.*$/,"");
          if(forbidden.test(path)||/\.[jt]sx$/.test(path))this.error("输出模块含旧依赖:"+path);
          if(path.includes("/node_modules/"))modules.add(path.split("/node_modules/").pop()!);
        }
        chunks.push({file:out.fileName,sha:sha(out.code),entry:out.isEntry,imports:out.imports,lazy:out.dynamicImports});
      }
      const vendors=[...modules].sort();
      if(!vendors.some(id=>/^@vue\/runtime-dom\//.test(id))||!vendors.some(id=>id.startsWith("naive-ui/")))
        this.error("未检出 Vue3 与 Naive UI 运行图");
      const files=[...inputs].sort(([a],[b])=>a.localeCompare(b,"en"));
      for(const [file,digest] of files)if(digest!==sha(readFileSync(resolve(checkout,file))))this.error("编译时源码发生变化:"+file);
      const manifest={workerEntries:[...workers.entries].sort(),workerFiles:[...workers.inputs.keys()].sort(),
        kind:local?LOCAL_KIND:partial?"workbench-preview":"desktop-vue",react:vendors.filter(id=>forbidden.test(id)),files,
        sourceSha256:sha(JSON.stringify(files)),vendors,chunks,
        ...(local?{qualification:"not_runtime_qualified",
          sourceSizeExceptions:[...local].sort(([a],[b])=>a.localeCompare(b,"en")).map(([file,lines])=>({file,lines}))}:{})};
      for(const row of chunks){
        if(row.sha!==sha(readFileSync(resolve(options.dir,row.file))))this.error("产物与最终输出不符："+row.file);
      }
      writeFileSync(resolve(dirname(options.dir),"native-graph.json"),JSON.stringify(manifest,null,2)+"\n",{flag:"wx"});
    },
  };
}

export default defineConfig(({mode})=>{
  const partial=mode==="workbench";
  const local=mode===LOCAL_MODE?new Map<string,number>():undefined;
  const worker:WorkerGraph={modules:new Set(),inputs:new Map(),entries:new Set()};
  return {
    root,publicDir:resolve(client,"public"),base:"./",plugins:[pure(partial,worker,local),tailwindcss()],
    worker:{plugins:()=>[workerGate(worker,local)]},
    define:{__VUE_OPTIONS_API__:true,__VUE_PROD_DEVTOOLS__:false,__VUE_PROD_HYDRATION_MISMATCH_DETAILS__:false},
    build:{rollupOptions:{input:{main:resolve(root,"index.html"),...(!partial?{
      pet:resolve(root,"pet.html"),microapp:resolve(root,"microapp.html"),
    }:{})}}},
    resolve:{dedupe:["vue","naive-ui"],alias:[
      {find:/^vue$/,replacement:resolve(client,"node_modules/vue/dist/vue.runtime.esm-bundler.js")},
      {find:/^naive-ui$/,replacement:resolve(client,"node_modules/naive-ui/es/index.mjs")},
      {find:/^@chatcoder\/shared$/,replacement:resolve(checkout,"packages/shared/src/index.ts")},
      {find:/^@chatcoder\/shared\/(.+)$/,replacement:resolve(checkout,"packages/shared/src/$1")},
    ]},
  };
});
