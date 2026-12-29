<script setup lang="ts">
import { computed,onBeforeUnmount,ref,shallowRef,useTemplateRef,watch } from "vue";
import NativeDecisionHistory from "./NativeDecisionHistory.vue";
import {openGallery} from "../design/lightboxStore";
import Glyph from "../design/atoms/Glyph.vue";
import {GLYPHS} from "../../../client/src/components/iconkit/glyphs";
import { ActionHeading } from "../plugins/actionHeading";
import { writeClipboardText } from "../core/clipboard";
import { actionLine, leafOf } from "./processPresentation";
import { NButton, NCollapseTransition } from "naive-ui";
import type { NativeTranscriptModel } from "./types";
import { completedWriteTool,matchesSavedToolCall,sameSavedToolTarget,type SavedToolDiff } from "./savedToolEdit";
import { observeSavedToolCard } from "./savedToolEditView";
import { data, extractArgs, extractCommand, labels, patchPreview, print, sqlTable, text, tool, type Group } from "./tools";
import NativeCodeBlock from "./NativeCodeBlock.vue";
import NativeInteractiveUiCard from "./NativeInteractiveUiCard.vue";

const EXT_LANG: Record<string, string> = {
  ts: "typescript", tsx: "tsx", js: "javascript", jsx: "jsx", mjs: "javascript", cjs: "javascript",
  vue: "html", html: "html", htm: "html", css: "css", scss: "scss", less: "less",
  json: "json", toml: "toml", yaml: "yaml", yml: "yaml", xml: "xml", svg: "xml",
  rs: "rust", py: "python", go: "go", java: "java", kt: "kotlin", c: "c", cpp: "cpp", h: "cpp", cs: "csharp",
  sql: "sql", sh: "bash", bash: "bash", ps1: "powershell", bat: "batch", md: "markdown", dockerfile: "dockerfile",
};
function inferCodeLang(path: string, toolName: string): string {
  const ext = path.replace(/\\/g, "/").split("/").pop()?.split(".").pop()?.toLowerCase() ?? "";
  if (ext && EXT_LANG[ext]) return EXT_LANG[ext];
  if (["terminal_exec", "bash", "shell", "shell_exec", "run_command", "execute_command", "exec_command", "ci_run"].includes(toolName)) return "bash";
  if (toolName.startsWith("db_")) return "sql";
  return "";
}

const props = defineProps<{ group: Group; shots?:ReadonlyMap<string,{src:string;alt:string;width:number;source:string}>; live?:boolean; hit?: number; model: NativeTranscriptModel }>();
const shot=computed(()=>props.shots?.get(props.group.key));
const awaitingShot=computed(()=>{
  if(!props.live||props.group.reply)return false;
  const name=tool(props.group),args=data(data(props.group.first?.content).args);
  return name==="browser_screenshot"||name==="desktop_screenshot"||name.startsWith("desktop_")&&args.then_shot===true||
    name==="browser_batch"&&(args.then==="screenshot"||Array.isArray(args.actions)&&args.actions.some(a=>data(a).action==="screenshot"));
});
function inspectShot(){
  if(!props.shots||!shot.value)return;
  const images=Array.from(props.shots.values());
  openGallery(images.map(s=>({src:s.src,alt:s.alt})),images.indexOf(shot.value));
}
const expanded = ref(false);
const toolCard = useTemplateRef<HTMLElement>("toolCard");
const saved = shallowRef<SavedToolDiff>();
const savedStatus = ref<"loading"|"unavailable">();
const savedTarget = computed(()=>{
  const {group,model}=props;
  const reply=group.reply;
  if(!reply||model.embedded)return;
  const target=model.savedToolEdit?.target(reply);
  if(target&&target.callKey===group.key&&matchesSavedToolCall(group.first,target))return target;
});
const savedPossible = computed(()=>!props.model.embedded&&!!props.model.savedToolEdit&&
  !!completedWriteTool(props.group.reply));
const savedLabel = computed(()=>props.model.en?"Saved historical diff":"已保存的历史差异");
let request:{controller:AbortController;view:NonNullable<ReturnType<typeof observeSavedToolCard>>}|undefined;
let panelView:{current:()=>boolean;release:()=>void}|undefined;
function clearSaved(){
  panelView?.release();panelView=undefined;
  const stale=request;
  request=undefined;
  stale?.controller.abort();
  stale?.view.dispose();
  saved.value=undefined;
  savedStatus.value=undefined;
}
watch([()=>props.group,()=>props.model.savedToolEdit?.revision,savedTarget],clearSaved,{flush:"sync"});
onBeforeUnmount(clearSaved);

async function showSaved(event:MouseEvent){
  const tool=props.model.savedToolEdit,reply=props.group.reply;
  const card=toolCard.value,target=savedTarget.value,revision=tool?.revision;
  if(!event.isTrusted||request||!tool||!reply||!card||!target)return;
  const view=observeSavedToolCard(card,clearSaved);
  if(!view)return;
  const owner={controller:new AbortController(),view};
  request=owner;
  savedStatus.value="loading";
  const current=()=>request===owner&&tool===props.model.savedToolEdit&&tool.revision===revision&&
    view.current()&&sameSavedToolTarget(savedTarget.value,target);
  try{
    const response=await tool.read(reply,current,owner.controller.signal);
    if(!current())return;
    saved.value=response??undefined;
    savedStatus.value=response?undefined:"unavailable";
  }catch{
    if(current())savedStatus.value="unavailable";
  }finally{
    // Keep observation while rendering verified data. An unavailable read can be manually retried.
    if(request===owner&&!saved.value){
      owner.view.dispose();request=undefined;
    }
  }
}
const matched = computed(() => !!props.hit && (props.hit === props.group.first?.id || props.hit === props.group.reply?.id));
const details = computed(() => {
  const group = props.group;
  const input = data(group.first?.content);
  const reply = data(group.reply?.content ?? group.extra);
  const args = input.args ?? input.arguments ?? reply.args ?? reply.args_preview;
  const stat = data(reply.change_stat);
  const name = tool(group);
  return {
    name,args,stat,recordUnconfirmed:reply.change_recorded===false||reply.record_status==="unconfirmed",replyData:data(reply.data),
    path: text(data(args).path ?? data(args).file_path ?? data(args).filepath ?? stat.path ?? input.path),
    label: Object.hasOwn(labels, name) ? labels[name][props.model.en ? 1 : 0] : name || (props.model.en ? "Tool" : "工具"),
    ms: typeof reply.duration_ms === "number" ? Math.round(reply.duration_ms) + " ms" : "",
    // 对齐老版 buildLeaf：只把字符串输出当结果。此前回落到 reply.data 会把结构化对象整坨
    // 序列化成 JSON 摊进消息流，展开工具行看到的就不再是可读输出。
    output: [reply.output,reply.output_preview,reply.exit_note].find(v=>typeof v==="string"&&v!=="") ?? "",
    error: typeof reply.error==="string" ? reply.error : "",exit:text(reply.exit_note),
  };
});
const isPresentUi = computed(() => details.value.name === "present_ui");

// 调用参数不再默认摊开：老版展开区只给命令头 / 输出 / 结构化视图，参数要用户主动要看。
const argsOpen=ref(false);
const argumentText = computed(() => matched.value || argsOpen.value ? print(details.value.args) : "");
const result = computed(() => expanded.value || matched.value ? print(details.value.output) : "");
const rawOpen=ref(false);
watch(()=>props.group.first?.id??props.group.key,()=>{rawOpen.value=false;argsOpen.value=false;});
const outputPage=ref(0),pageChars=8192;
const pages=computed(()=>Math.max(1,Math.ceil(result.value.length/pageChars)));
watch([()=>props.group.first?.id,()=>props.group.key],()=>outputPage.value=0);
watch(pages,n=>outputPage.value=Math.min(outputPage.value,n-1));
const pageText=computed(()=>{
  if(matched.value||pages.value===1)return result.value;
  // Keep both halves of any surrogate pair on the same page.
  const s=result.value;
  const edge=(n:number)=>{const start=Math.min(s.length,n*pageChars),c=s.charCodeAt(start);return start+(c>=0xdc00&&c<=0xdfff?1:0);};
  return s.slice(edge(outputPage.value),edge(outputPage.value+1));
});
const domain=computed(()=>{
  const name=details.value.name,a=data(details.value.args),d=details.value.replyData;
  if(name.startsWith("db_"))return {kind:"SQL",label:text(a.sql),detail:[
    (result.value.match(/耗时\s*\d+\s*ms/)??[])[0],(result.value.match(/影响\s*[\d?]+\s*行/)??[])[0]
  ].filter(Boolean).join(" · ")};
  if(name==="microapp_call")return {kind:"微应用调用",label:[text(a.appId??a.app_id??d.appId),text(a.method??d.method)].filter(Boolean).join(" · "),
    detail:text(a.version??d.version)};
  if(["subagent_question","subagent_report","subagent_completion","subsession_question","subsession_report","subsession_result"].includes(name)){
    return {kind:name.includes("question")?"协作提问":name.includes("report")?"协作汇报":"协作结果",
      label:text(a.question??a.message??d.question??d.message),detail:text(a.title??d.title)};
  }
  return undefined;
});
const command=computed(()=>extractCommand(extractArgs(details.value.args)));
const outputLang=computed(()=>inferCodeLang(details.value.path,details.value.name));
const isCodeOutput=computed(()=>!!outputLang.value||["fs_read","read_file_range","fs_write","editor_apply_diff","multi_file_edit","terminal_exec","shell_exec","bash","shell","run_command","execute_command","exec_command"].includes(details.value.name));
const copied=ref("");
let copyEpoch=0;
let timer=0;
onBeforeUnmount(()=>{copyEpoch++;window.clearTimeout(timer);});
async function copy(value:string){
  const token=++copyEpoch;
  const ok=await writeClipboardText(value);
  if(token!==copyEpoch)return;
  copied.value=ok?"已复制":"复制失败";
  window.clearTimeout(timer);
  timer=window.setTimeout(()=>copied.value="",1600);
}
const hits=computed(()=>{
  if(!open.value||matched.value||result.value.length>65536||leafOf(props.group).tool!=="fs_grep")return;
  const grouped=new Map<string,{line:string;rest:string}[]>();
  let count=0;
  for(const match of result.value.matchAll(/^((?:[a-z]:)?[^:\r\n]+?):(\d+):[ \t]?(.*)$/gim)){
    if(++count>30)continue;
    const [,path,line,rest]=match;
    const rows=grouped.get(path)??[];
    rows.push({line,rest});
    grouped.set(path,rows);
  }
  return count?{grouped,count}:undefined;
});
const table = computed(() => expanded.value || matched.value ? sqlTable(props.group, details.value.output) : undefined);
const diff = computed(() => expanded.value || matched.value ? patchPreview(props.group, details.value.output) : undefined);
const streaming = computed(() => {
  if (!expanded.value && !matched.value) return "";
  const { group, model } = props;
  return props.live && !group.reply && group.key && model.toolOutput && Object.hasOwn(model.toolOutput, group.key)
    ? model.toolOutput[group.key] : "";
});
const open = computed(()=>expanded.value || matched.value);
import {useProjectReadIntent} from "./projectReadIntent";
const projectRead=useProjectReadIntent();
const heading = computed(()=>{
  const view=actionLine(leafOf(props.group), open.value, ()=>{
    if (!matched.value) expanded.value=!expanded.value;
  });
  view.openFile=projectRead?.(props.group.first,view.path)??undefined;
  const proof=savedTarget.value, source=props.group;
  // 写工具查看的是“本次调用的历史差异”，绝不把当前文件、Git 工作区或同名调用当作替代。
  if(!view.openFile && view.write && view.path && proof && proof.path===view.path){
    view.openFile=event=>{
      const card=toolCard.value,tool=props.model.savedToolEdit,reply=props.group.reply;
      if(!event.isTrusted||!tool?.openPanel||!reply||!card||props.group!==source||!sameSavedToolTarget(savedTarget.value,proof))return;
      if(panelView?.current()){if(!tool.openPanel(reply,event,panelView.current))savedStatus.value="unavailable";return;}
      panelView?.release();panelView=undefined;
      const alive=ref(true),view=observeSavedToolCard(card,()=>{alive.value=false;});
      if(!view)return;
      // 只保留目前点击的来源，折叠、复用、滚出窗口或切会话都要撤销读取；不回退打开活文件。
      const stillHere=()=>alive.value&&view.current()&&props.group===source&&sameSavedToolTarget(savedTarget.value,proof);
      if(!tool.openPanel(reply,event,stillHere)){view.dispose();savedStatus.value="unavailable";return;}
      panelView={current:stillHere,release:()=>{alive.value=false;view.dispose();}};
    };
  }
  const requested=props.model.embedded&&props.group.first&&!props.group.reply&&props.model.childTrace?.requested(props.group.first);
  if(view.running&&requested)view.note="已请求，等待本次结果";
  else if(view.running&&!props.live){view.running=false;view.note=props.group.reply?"已收到结果，执行状态未核实":"未收到结果";}
  if(details.value.exit)view.meta="· "+details.value.exit;
  else if(hits.value)view.meta="· "+hits.value.grouped.size+" 个文件 · "+hits.value.count+" 处匹配";
  if(["ask_user_question","AskUser"].includes(details.value.name)){
    view.verb=props.model.en?"Ask":"提问";
    if(!source.reply&&props.model.running&&props.model.approvals?.some(a=>a.detail.kind==="question"&&a.sessionId===props.model.sessionId)&&source.first?.turn_id===props.model.runId)
      view.note="等待回答";
  }else if(props.model.en)view.verb=details.value.label;
  return view;
});
watch(open,value=>{if(!value)clearSaved();},{flush:"sync"});
</script>

<template>
  <div v-if="['plan_workflow','PlanWorkflow'].includes(details.name)"
    :data-message-id="matched?hit:group.first?.id??group.reply?.id" :data-find-hit="matched||undefined">
    <NativeDecisionHistory :group="group" :model="model" :live="live" :found="matched"/>
  </div>
  <NativeInteractiveUiCard v-else-if="isPresentUi" :group="group" :model="model" :live="live" />
  <div v-else ref="toolCard" class="tc-node ntr-step" :data-message-id="['ask_user_question','AskUser'].includes(details.name)?(matched?hit:group.first?.id??group.reply?.id):undefined" :data-find-hit="matched||undefined">
    <ActionHeading :model="heading"/>
    <div v-if="shot||awaitingShot" class="shot-card wb-tool-shot">
      <div class="shot-head">
        <span class="shot-head-ic"><Glyph :path="details.name.startsWith('browser_')?GLYPHS.global:GLYPHS.desktop" :size="14"/></span>
        <span class="shot-head-label">{{shot?.alt||'正在截图…'}}</span>
        <span v-if="shot?.source" class="shot-head-src">{{shot.source}}</span>
      </div>
      <button v-if="shot" type="button" class="btn shot-thumb" :style="{width:shot.width+'px',height:'150px',padding:0}" aria-label="查看大图" @click="inspectShot">
        <img :src="shot.src" :alt="shot.alt" loading="lazy" decoding="async" draggable="false"/>
      </button>
      <div v-else class="shot-thumb is-loading" style="width:240px;height:150px" aria-hidden="true"/>
    </div>

    <NCollapseTransition :show="open">
    <NativeDecisionHistory v-if="['ask_user_question','AskUser'].includes(details.name)" :group="group" :model="model" :live="live" :found="matched"/>
    <div v-else class="tc-output ntr-step-body" :inert="!open">
      <p v-if="details.recordUnconfirmed" class="ntr-hint" role="status">文件操作已返回，但历史追踪记录未核实。不要仅因缺少记录再次执行。</p>
      <p v-if="group.extra?._brief===true" class="ntr-hint">此处保留早先调用的位置与结果摘要，完整详情以实际归档为准。</p>
      <section v-if="open&&domain" class="ntr-tool-domain">
        <strong>{{domain.kind}}</strong><small v-if="domain.detail"> · {{domain.detail}}</small>
        <pre v-if="domain.label" tabindex="0">{{domain.label}}</pre>
      </section>
      <NativeCodeBlock v-if="command&&!matched" :source="command" language="bash" :en="model.en" source-only />
      <pre v-if="details.args !== undefined && (matched||argsOpen)" :data-message-id="group.first?.id"
        :data-find-hit="hit && group.first?.id === hit || undefined" tabindex="0">{{ argumentText }}</pre>
      <pre v-if="streaming && streaming !== result" tabindex="0">{{ streaming }}</pre>
      <div v-if="table" class="ntr-tool-table-wrap" tabindex="0">
        <table class="ntr-tool-table">
          <thead><tr><th v-for="(column, i) in table.columns" :key="i" scope="col">{{ column }}</th></tr></thead>
          <tbody><tr v-for="(row, i) in table.rows" :key="i"><td v-for="(cell, j) in row" :key="j">{{ cell }}</td></tr></tbody>
        </table>
        <p v-if="!table.rows.length">{{ model.en ? "No rows" : "无结果行" }}</p>
        <p v-if="table.truncated" data-tool-truncated>{{ model.en ? "Showing the first 30 rows" : "仅显示前 30 行" }}</p>
      </div>
      <template v-if="diff">
        <p data-diff-preview>{{ model.en ? "Tool output diff preview" : "工具输出中的差异预览" }}</p>
        <pre class="ntr-tool-diff" tabindex="0"><span v-for="(line, i) in diff.lines" :key="i"
          :data-diff-kind="line.kind">{{ line.text || " " }}</span></pre>
        <p v-if="diff.truncated" data-tool-truncated>{{ model.en ? "Showing the first 120 lines" : "仅显示前 120 行" }}</p>
      </template>
      <div v-if="hits" class="tc-grep">
        <div v-for="[path,lines] in hits.grouped" :key="path">
          <strong>{{path}}</strong>
          <pre v-for="(line,i) in lines" :key="i"><span>{{line.line}}</span> {{line.rest}}</pre>
        </div>
        <small v-if="hits.count>30">仅显示前 30 处匹配</small>
      </div>
      <div v-if="result && (table || diff || hits) && !matched" class="ntr-tool-raw">
        <button type="button" class="btn btn-xs btn-ghost" :aria-expanded="rawOpen" @click="rawOpen=!rawOpen">
          {{model.en?(rawOpen?"Hide raw output":"Raw output"):(rawOpen?"收起原始输出":"查看原始输出")}}
        </button>
        <NCollapseTransition :show="rawOpen">
          <pre :data-message-id="group.reply?.id" tabindex="0">{{ pageText }}</pre>
        </NCollapseTransition>
      </div>
      <NativeCodeBlock v-else-if="result && isCodeOutput && !matched" :source="pageText" :language="outputLang || 'text'" :en="model.en" source-only :data-message-id="group.reply?.id" />
      <pre v-else-if="result" :data-message-id="group.reply?.id"
        :data-find-hit="hit && group.reply?.id === hit || undefined" tabindex="0">{{ pageText }}</pre>

      <nav v-if="open&&!matched&&pages>1&&(!(table||diff||hits)||rawOpen)" class="tc-raw-pages" aria-label="原始输出分页">
        <button class="btn btn-xs btn-ghost" :disabled="!outputPage" @click="outputPage--">上一页</button>
        {{outputPage+1}} / {{pages}}
        <button class="btn btn-xs btn-ghost" :disabled="outputPage+1>=pages" @click="outputPage++">下一页</button>
      </nav>
      <pre v-if="details.error&&details.error!==result" class="tc-error-output" tabindex="0">{{details.error}}</pre>
      <div v-if="command||result||details.error||(open&&details.args!==undefined)" class="tool-copy">
        <small role="status">{{copied}}</small>
        <button v-if="open&&details.args!==undefined&&!matched" type="button" class="btn btn-xs btn-ghost" :aria-expanded="argsOpen" @click="argsOpen=!argsOpen">
          {{ model.en ? (argsOpen?"Hide call arguments":"Call arguments") : (argsOpen?"收起调用参数":"查看调用参数") }}
        </button>
        <button v-if="result||details.error" type="button" class="btn btn-xs btn-ghost" @click="copy([result,details.error!==result&&details.error].filter(Boolean).join('\n'))">复制输出</button>
      </div>
      <p v-if="open && !result && !details.error && !streaming && !table && !diff && !argsOpen" class="tc-plain">{{heading.note|| (heading.running?'正在执行，暂时还没有返回内容':heading.failed?'执行失败，没有返回错误信息':'执行完成，没有返回内容')}}</p>
      <div v-if="open && savedPossible">
        <NButton v-if="savedTarget && !saved" size="tiny" quaternary :loading="savedStatus==='loading'"
          :disabled="savedStatus==='loading'" @click="void showSaved($event)">
          {{ model.en ? "View saved historical diff" : "查看已保存的历史差异" }}
        </NButton>
        <p v-if="!savedTarget || savedStatus==='unavailable'" class="ntr-hint" role="status">
          {{ model.en ? "No verifiable saved diff for this call. The tool output above is separate."
            : "本次调用没有可核对的已保存差异。上方显示的是独立的工具输出。" }}
        </p>
        <section v-if="saved" :aria-label="savedLabel" data-saved-tool-diff>
          <p><strong>{{ savedLabel }}</strong> · <bdi>{{ saved.path }}</bdi>
            <span class="ntr-step-change">{{ "+" + saved.additions + " −" + saved.deletions }}</span>
          </p>
          <pre v-if="saved.lines.length" class="ntr-tool-diff" tabindex="0"><span v-for="(line,i) in saved.lines" :key="i"
            :data-diff-kind="line.type==='ctx'?'context':line.type==='del'?'remove':'add'">{{ (line.type==='add'?'+ ':line.type==='del'?'− ':'  ')+line.text }}</span></pre>
          <p v-else class="ntr-hint">{{ model.en ? "No saved text changes" : "没有已保存的文本改动" }}</p>
          <p v-if="saved.truncated" class="ntr-hint" data-tool-truncated>
            {{ model.en ? "Partial historical diff (" + saved.lines.length + " shown lines)"
              : "历史差异不完整，显示 " + saved.lines.length + " 行" }}
          </p>
        </section>
      </div>
    </div>
    </NCollapseTransition>
  </div>
</template>

<style scoped>
.ntr-ui-card { border: 1px solid var(--border); border-radius: var(--r-lg, 12px); background: var(--bg-panel); overflow: hidden; margin: 6px 0; }
.ntr-ui-card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 12px; border-bottom: 1px solid var(--border); font-size: 12.5px; }
.ntr-ui-iframe { display: block; width: 100%; min-height: 220px; border: none; background: var(--bg-elevated, #fff); }
.ntr-sub-pill { font-size: 11px; padding: 1px 7px; border-radius: 999px; background: var(--bg-elevated); border: 1px solid var(--border); color: var(--text-2); }
</style>


<style scoped>
.tool-command,.tool-copy {display:flex;align-items:center;gap:8px;justify-content:flex-end}
.tc-raw-pages {display:flex;align-items:center;flex-wrap:wrap;gap:6px}
.tool-command pre {flex:1;min-width:0;white-space:pre-wrap;overflow-wrap:anywhere}
.tool-copy small,.tc-grep pre span {color:var(--text-3)}
.tc-grep strong {font-size:var(--fs-sm);overflow-wrap:anywhere}
.tc-grep pre {margin:0;white-space:pre-wrap;line-height:1.6}
</style>
