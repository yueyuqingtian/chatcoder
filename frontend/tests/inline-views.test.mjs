import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath,pathToFileURL} from "node:url";

const require = createRequire(new URL("../../client/package.json", import.meta.url));
const {build} = require("esbuild");
const {createElement} = require("react");
const {renderToStaticMarkup} = require("react-dom/server");

async function load() {
  const compiled = await build({
    stdin:{
      contents:[
        'export {createViews} from "./client/src/plugins/viewSlots";',
        'export {desktop} from "./frontend/src/core/slots";',
        'export {localClient} from "./frontend/src/core/plugins";',
      ].join("\n"),
      resolveDir:fileURLToPath(new URL("../../",import.meta.url)),
    },
    format:"esm", target:"es2022", bundle:true, write:false,
    plugins:[{name:"shared-react", setup(ctx) {
      ctx.onResolve({filter:/^react$/},({path})=>({path:pathToFileURL(require.resolve(path)).href,external:true}));
    }}],
  });
  return import("data:text/javascript;base64,"+Buffer.from(compiled.outputFiles[0].contents).toString("base64"));
}

test("实际 React 兼容口读取同一 WebKernel：局部覆盖、卸载、回退与重新注册", async()=>{
  const {createViews,desktop,localClient}=await load();
  const group="workbench.inline-test";
  const defaults={first:()=>"one",second:()=>"two"};
  const views=createViews(group,defaults);
  function Render(){
    const a=views.useView("first");
    const b=views.useView("second");
    return createElement("span",null,a()+" / "+b());
  }
  const read=()=>renderToStaticMarkup(createElement(Render));
  assert.equal(read(),"<span>one / two</span>");
  const release=desktop.boot([localClient("reviewed.inline-test",({slots})=>{
    slots.inject(group,()=>slots.register({slot:group,id:"reviewed",key:"first",priority:1,component:()=>"changed"}));
  })]);
  assert.equal(read(),"<span>changed / two</span>");
  assert.equal(desktop.slots.component(group,"second"),defaults.second);
  views.dispose();
  assert.equal(read(),"<span>one / two</span>");
  const next=createViews(group,defaults);
  assert.equal(read(),"<span>changed / two</span>");
  release();
  assert.equal(read(),"<span>one / two</span>");
  next.dispose();
  assert.deepEqual(desktop.slots.resolve(group),[]);
});
