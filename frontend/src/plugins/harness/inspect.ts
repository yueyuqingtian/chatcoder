import satisfies from "semver/functions/satisfies";
import { inspectDsh,SETTINGS_MODULE } from "../../core/dsh";
import { providers } from "../../core/pinnedActions";

export const targets=Object.freeze(["0.3.0-rc.2","0.3.0-rc.3"] as const);
export const manifestLimit=512*1024;
type Json=Record<string,unknown>;
const object=(v:unknown):v is Json=>!!v&&typeof v==="object"&&!Array.isArray(v);
const name=(v:unknown):v is string=>typeof v==="string"&&v.length<215&&/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(v);
const safe=(v:unknown):v is string=>typeof v==="string"&&v.length<=256&&!/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(v);
const text=(v:unknown):v is string=>safe(v)&&v.trim().length>0;
const patch=(v:unknown):v is string=>text(v)&&/^(?:\.\/)?(?:[a-zA-Z0-9_-][\w.-]*\/)*[a-zA-Z0-9_-][\w.-]*\.ya?ml$/.test(v);
const workspace=new Set(["workspace:*","workspace:^","workspace:~"]);
function requirements(manifest:Json):[string,string][]{
  const engines=Object.hasOwn(manifest,"engines")?manifest.engines:{};
  if(!object(engines))throw Error("engines 应为对象");
  if(Object.hasOwn(engines,"dsh")){
    if(!safe(engines.dsh))throw Error("engines.dsh 版本范围无效");
    return [["engines.dsh",engines.dsh]];
  }
  const peers=Object.hasOwn(manifest,"peerDependencies")?manifest.peerDependencies:{};
  if(!object(peers)||Object.values(peers).some(x=>typeof x!=="string"))throw Error("同级依赖格式无效");
  const result:[string,string][]=[];
  for(const [key,range] of Object.entries(peers)){
    if(key!=="@deepseek-ai/dsh"&&!key.startsWith("@deepseek-ai/dsh-"))continue;
    if(!name(key)||!safe(range)||result.length>=512)throw Error("DSH 同级依赖声明无效");
    result.push([key,range]);
  }
  return result;
}
function array<T extends string>(input:unknown,validate:(value:unknown)=>value is T,label:string){
  if(!Array.isArray(input)||input.length>512||!input.every(validate))throw Error(label+" 声明无效");
  return [...input] as T[];
}

// plan-20261217-kernel：清单只能提示合同的关联，不是签名，尤其不能把“依赖某模块”解释成“已提供该能力”。
const contracts=[
  {module:"@deepseek-ai/dsh-client-ui-commands",area:"客户端命令",local:"仅受审的本地动作。弹窗选择器和宿主命令未接入。"},
  {module:"@deepseek-ai/dsh-client-resources",area:"资源订阅",local:"仅限本次选择的清单。不能访问其他地址或会话资源。"},
  {module:SETTINGS_MODULE,area:"设置操作",local:"只支持清单检查窗内的受审按钮，不加载外部视图。"},
  ...Object.entries(providers).map(([slot,module])=>({module,area:slot,local:"内置侧栏已适配此动作列表，不运行原包。"})),
];
function associations(pkg:string,inject:string[]){
  return contracts.filter(row=>pkg===row.module||inject.includes(row.module)).map(row=>({
    ...row,relation:pkg===row.module?"同名模块":"声明依赖",
  }));
}

// plan-20261217-kernel：只接受数据，路径仅供展示，不读所引用的 YAML，不执行脚本，也不按包名发权。
export function readManifest(source:string){
  if(source.length>manifestLimit||new TextEncoder().encode(source).length>manifestLimit)throw Error("清单超过 512 KiB");
  let manifest:unknown;
  try{manifest=JSON.parse(source.replace(/^\uFEFF/,""));}catch{throw Error("需要有效的 JSON 清单");}
  if(!object(manifest)||!object(manifest.dsh))throw Error("缺少有效的 dsh 声明");
  const dsh=manifest.dsh;
  // plan-20261217-kernel：本地配置档无需发布身份；只给纯配置档补显示标题，不替插件或配置包生成身份。
  const anonymous=!Object.hasOwn(manifest,"name")&&Object.hasOwn(dsh,"profile")&&Object.keys(dsh).length===1;
  const packageName=anonymous?"本地配置档（未命名）":name(manifest.name)?manifest.name:undefined;
  if(!packageName)throw Error("缺少有效的包名");
  const kinds:string[]=[],inject:string[]=[],external:string[]=[],slots:string[]=[];
  const rules=requirements(manifest);
  let patches:string[]=[],bundles:string[]=[],platforms:string[]=[];
  if(Object.hasOwn(dsh,"bundle")){
    if(!object(dsh.bundle))throw Error("dsh.bundle 格式无效");
    const files=dsh.bundle.patch;
    patches=array(typeof files==="string"?[files]:files,patch,"配置补丁");
    if(Object.hasOwn(dsh.bundle,"platforms"))platforms=array(dsh.bundle.platforms,text,"平台");
    kinds.push("配置包");
  }
  if(Object.hasOwn(dsh,"profile")){
    if(!object(dsh.profile))throw Error("dsh.profile 格式无效");
    if(Object.hasOwn(dsh.profile,"bundles"))bundles=array(dsh.profile.bundles,name,"配置档");
    kinds.push("配置档");
  }
  let web=false;
  if(Object.hasOwn(dsh,"client")){
    const client=inspectDsh(manifest);
    if(client.state==="invalid")throw Error("客户端入口声明无效");
    web=client.state==="web";
    kinds.push(web?"Web 客户端":"其他平台客户端");
    if(client.state==="web"){
      const declaration=client.manifest.dsh.client;
      inject.push(...array(declaration.inject??[],name,"注入模块"));
      external.push(...array(declaration.external??[],text,"外部依赖"));
      for(const [key,value] of Object.entries(providers)){
        if(inject.includes(value)||packageName===value)slots.push(key);
      }
    }
  }
  if(!kinds.length)throw Error("未识别到配置包、配置档或客户端");
  const compatibility=targets.map(target=>({
    target,missing:rules.filter(([key,range])=>{
      if(key!=="engines.dsh"&&workspace.has(range))return false;
      return !range.trim()||!satisfies(target,range,{includePrerelease:true});
    }).map(([key,range])=>key+" "+(range.trim()||"（空范围）")),
  }));
  const capabilities=[...inject,...external];
  const react=capabilities.some(x=>/^react(?:-dom)?(?:\/|$)/.test(x))||
    [manifest.dependencies,manifest.peerDependencies,manifest.devDependencies].some(v=>object(v)&&("react" in v||"react-dom" in v));
  return {
    name:packageName,version:text(manifest.version)?manifest.version:"未注明",kinds,
    layers:[...patches,...bundles],patches,bundles,platforms,capabilities,inject,external,slots,
    compatibility,rules,react,web,contracts:web?associations(packageName,inject):[],
  };
}
