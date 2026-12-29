import {ref,watch,onBeforeUnmount,type Ref} from "vue";
type Token={text:string;cls?:string};
type Source={key:number;text:string};
const languages:Record<string,string>={ts:"typescript",tsx:"typescript",mts:"typescript",cts:"typescript",js:"javascript",jsx:"javascript",
  mjs:"javascript",cjs:"javascript",py:"python",json:"json",jsonc:"json",css:"css",scss:"scss",less:"less",html:"xml",htm:"xml",
  xml:"xml",vue:"xml",svg:"xml",md:"markdown",sh:"bash",bash:"bash",ps1:"powershell",rs:"rust",go:"go",java:"java",kt:"kotlin",kts:"kotlin",
  c:"cpp",cpp:"cpp",cc:"cpp",h:"cpp",hpp:"cpp",yaml:"yaml",yml:"yaml",sql:"sql",ini:"ini",toml:"ini",env:"ini",properties:"ini"};
function decode(v:string){
  const values:Record<string,string>={amp:"&",lt:"<",gt:">",quot:'"',apos:"'","#x27":"'","#39":"'"};
  return v.replace(/&(amp|lt|gt|quot|apos|#x27|#39);/g,(_,k:string)=>values[k]);
}
/** 仅从内置高亮器提取 span 类；源码字符始终通过 Vue 文本插值，不注入 HTML。 */
function tokens(html:string):Token[]{
  const chunks:Token[]=[],stack:string[]=[];const tags=/<span class="([a-zA-Z0-9_ -]+)">|<\/span>/g;
  let at=0,m:RegExpExecArray|null;
  while((m=tags.exec(html))){if(m.index>at)chunks.push({text:decode(html.slice(at,m.index)),cls:stack.join(" ")});
    if(m[1])stack.push(m[1]);else stack.pop();at=tags.lastIndex;}
  if(at<html.length)chunks.push({text:decode(html.slice(at)),cls:stack.join(" ")});
  return chunks;
}
export function useGitPatchHighlight(path:Ref<string>,rows:Ref<Source[]>){
  const colored=ref<Record<number,Token[]>>({});let worker:Worker|undefined,version=0;
  watch([path,rows],()=>{
    const job=++version,src=rows.value,language=languages[path.value.split(".").pop()?.toLowerCase()??""];
    colored.value={};
    // 超大块保留即时纯文本；只在 worker 解析画面中有限行。
    if(!language||!src.length||src.length>1200||src.reduce((a,r)=>a+r.text.length,0)>120000)return;
    try{
      worker??=new Worker(new URL("../../../../client/src/components/ui/highlight.worker.ts",import.meta.url),{type:"module"});
      worker.onmessage=(event:MessageEvent<{id:number;lines:string[]|null}>)=>{
        const {id,lines}=event.data;if(id!==version||job!==version||!lines||lines.length!==src.length)return;
        colored.value=Object.fromEntries(src.map((row,i)=>[row.key,tokens(lines[i])]));
      };
      worker.onerror=()=>{worker?.terminate();worker=undefined;};
      worker.postMessage({id:job,source:src.map(r=>r.text).join("\n"),language});
    }catch{/* 无 Worker 时保持可信纯文本。 */}
  },{immediate:true});
  onBeforeUnmount(()=>{++version;worker?.terminate();worker=undefined;});
  return colored;
}
