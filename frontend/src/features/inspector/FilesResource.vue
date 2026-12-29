<script setup lang="ts">
/** 每次选中身份或路径变化时上层重新挂载并撤销旧请求。只读，不执行文档中的代码。 */
import { computed, defineAsyncComponent, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import {planRead} from "../../native-stream/decisionDraft";
import {getShellPort} from "../../ports/hostPort";
import GeneralChoice from "../settings/GeneralChoice.vue";
import Glyph from "../../design/atoms/Glyph.vue";
import {GLYPHS} from "../../../../client/src/components/iconkit/glyphs";
import { NButton, NSpin, NTooltip } from "naive-ui";
import { api, previewApi, type PreviewResource, type PreviewSource } from "../../../../client/src/api/client";
import { readableError } from "../../core/errorMessage";
import { wheelZoom } from "../../../../client/src/components/panel/wordZoom";
import { openLightbox } from "../../design/lightboxStore";
import { LiveCode } from "../../plugins/liveCode";
import { highlight } from "../../native-stream/highlight";
import type { SheetReader } from "../../panels/Spreadsheet";
import CollabMarkdown from "../collaboration/CollabMarkdown.vue";

const SheetPreview = defineAsyncComponent(() => import("./SheetView.vue"));
const DocumentReader = defineAsyncComponent(() => import("../../native-inspector/document").then((m) => m.DocumentReader));

const props = defineProps<{
  source?: PreviewSource;
  path: string;
  project: number;
  locate: (path: string) => void;
}>();

const info = shallowRef<PreviewResource>();
const failed = ref(false);
const failText = ref("");
const zoom = ref(100);
const previewMode = ref<"rendered" | "source">("rendered");
const cancelled = new AbortController();

const sheetReader: SheetReader | undefined = props.source
  ? {
      book: (s) => previewApi.workbook(props.source!, s),
      tile: (name, row, col, s) => previewApi.region(props.source!, name, row, col, s, true),
      wheel: wheelZoom,
    }
  : undefined;

const proof=computed(()=>props.source?.source==="project"&&props.source.project_id===props.project?
  planRead(props.source.session_id,props.project,props.source.path):undefined);
const planNotice=ref("");
async function verifiedPlan(resource:PreviewResource,expected:string){
  const src=props.source;
  if(!src||src.source!=="project"||resource.kind!=="text"||resource.truncated!==false||
     !Number.isSafeInteger(resource.size)||resource.size<1||resource.size>64000||!globalThis.crypto?.subtle)return;
  const url=new URL(previewApi.contentUrl(src,false,resource.mtime_ns),location.href);
  if(url.origin!==location.origin&&!(url.protocol==="http:"&&["127.0.0.1","localhost","[::1]"].includes(url.hostname)))return;
  const res=await fetch(url.href,{signal:cancelled.signal,cache:"no-store",redirect:"error"});
  if(res.status!==200||res.headers.has("content-range")||!res.body)return;
  const reader=res.body.getReader(),raw=new Uint8Array(resource.size);
  let len=0;
  try{
    for(;;){
      const {done,value}=await reader.read();if(done)break;
      if(len+value.byteLength>raw.length){await reader.cancel();return;}
      raw.set(value,len);len+=value.byteLength;
    }
  }finally{reader.releaseLock();}
  if(len!==raw.length)return;
  const digest=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",raw)),x=>x.toString(16).padStart(2,"0")).join("");
  if(digest!==expected)return {match:false as const};
  return {match:true as const,content:new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(raw)};
}
let seq = 0;
async function load() {
  const request = ++seq;
  failed.value = false;
  failText.value = "";
  info.value=undefined;planNotice.value="";
  const receipt=proof.value;
  try {
    const data: PreviewResource = props.source
      ? await previewApi.resolve(props.source, cancelled.signal)
      : {
          ...(await api.readProjectFile(props.project, props.path)),
          kind: "text",
          name: props.path.split("/").at(-1) ?? props.path,
        };
    if (request !== seq || cancelled.signal.aborted) return;
    if (data.kind === "directory") {
      props.locate(data.path);
      return;
    }
    if(receipt){
      let verified:Awaited<ReturnType<typeof verifiedPlan>>;
      try{verified=await verifiedPlan(data,receipt.digest);}catch{/* Ordinary preview is not digest evidence. */}
      if(request!==seq||cancelled.signal.aborted||proof.value!==receipt)return;
      if(verified?.match){
        planNotice.value="已核对：下方正文来自与本轮提案摘要一致的完整 Markdown 文件。确认时服务端会再次校验。";
        info.value={...data,content:verified.content};return;
      }
      planNotice.value=verified?"文件与本轮提案摘要不符；下面仅是普通预览，请重新生成计划后再确认。":"未能核对完整原始文件；下面仅是普通预览，不是本轮计划的确认凭据。";
    }else if(props.source?.source==="project"&&/^ai\/chatcoder-plan-\d+-\d+\.md$/.test(props.source.path)){
      planNotice.value="普通文件预览：未取得对应提案摘要，不代表当前确认的版本。";
    }
    info.value = data;
  } catch (err) {
    if (request === seq && !cancelled.signal.aborted) {
      const msg = readableError(err, "文件不可用，可能已移动或删除。");
      // plan-fix19-24：预览空态不再暴露冰冷的 HTTP 404 状态码。
      failText.value = /404|不存在/.test(msg)
        ? "未找到该文件，可能已被移动、重命名或删除。"
        : msg;
      failed.value = true;
    }
  }
}

watch(proof,()=>void load());
void load();
onBeforeUnmount(() => cancelled.abort());

const contentUrl = computed(() => {
  const data = info.value;
  if (!props.source || !data) return "";
  return previewApi.contentUrl(props.source, false, data.mtime_ns);
});

const isDoc = computed(() => !!props.source && !!info.value && ["pdf", "word", "presentation"].includes(info.value.kind));

const EXT_LANG: Record<string, string> = {
  ts: "typescript", tsx: "tsx", js: "javascript", jsx: "jsx", mjs: "javascript", cjs: "javascript",
  vue: "xml", html: "xml", htm: "xml", svg: "xml", xml: "xml", css: "css", scss: "scss",
  json: "json", md: "markdown", yml: "yaml", yaml: "yaml", toml: "ini", ini: "ini",
  rs: "rust", py: "python", go: "go", java: "java", kt: "kotlin", c: "c", h: "c", cpp: "cpp",
  sh: "bash", bash: "bash", ps1: "powershell", sql: "sql",
};
const codeLang = computed(() => {
  const ext = props.path.split(".").pop()?.toLowerCase() || "";
  return EXT_LANG[ext] || "";
});
const extLower = computed(() => props.path.split(".").pop()?.toLowerCase() || "");
const isMarkdown = computed(() => extLower.value === "md" || extLower.value === "markdown");
const isHtml = computed(() => extLower.value === "html" || extLower.value === "htm");
const shell=getShellPort();
const busy=ref<"open"|"download">();
const notice=ref("");
const isDelimited=computed(()=>["csv","tsv"].includes(extLower.value));
const originLabel=computed(()=>{
  const source=props.source?.source;
  if(source==="collaboration")return "协作项目";
  if(source==="upload"||source==="attachment")return "会话附件";
  return source==="local_ref"?"本地引用":"只读预览";
});
async function action(kind:"open"|"download"){
  const data=info.value;
  if(!data||busy.value)return;
  busy.value=kind;
  notice.value="";
  try{
    if(kind==="open"){
      if(!props.source||!shell.canOpenPath)throw Error();
      const loc=await previewApi.location(props.source);
      if(cancelled.signal.aborted)return;
      if(!loc.path||await shell.openPath(loc.path))throw Error();
    }else{
      let blob:Blob;
      if(props.source){
        const response=await fetch(previewApi.contentUrl(props.source,true,data.mtime_ns),{signal:cancelled.signal});
        if(!response.ok)throw Error();
        blob=await response.blob();
      }else{
        if(data.truncated||typeof data.content!=="string")throw Error();
        blob=new Blob([data.content],{type:"text/plain;charset=utf-8"});
      }
      if(cancelled.signal.aborted)return;
      const url=URL.createObjectURL(blob);
      const link=document.createElement("a");
      link.href=url;
      link.download=data.name||"附件";
      try{link.click();}finally{window.setTimeout(()=>URL.revokeObjectURL(url),1000);}
    }
  }catch (err){
    if(!cancelled.signal.aborted)notice.value=readableError(err,kind==="open"?"无法在系统应用中打开该文件。":"下载失败，请确认文件仍存在且可读取。");
  }finally{busy.value=undefined;}
}

// plan-ui06-1 限制预览表格的节点数量，保留引号内的分隔符、换行和双引号。
const table=computed(()=>{
  const rows:string[][]=[];
  const text=info.value?.content?.replace(/^\uFEFF/,"")??"";
  const separator=extLower.value==="tsv"?"\t":",";
  let row:string[]=[],value="",quoted=false,limited=false;
  const field=()=>{if(row.length<64)row.push(value);else limited=true;value="";};
  for(let i=0;i<text.length;i++){
    const char=text[i];
    if(rows.length===200){limited=true;break;}
    if(char==='"'&&(quoted||!value)){
      if(quoted&&text[i+1]==='"'){value+='"';i++;}
      else quoted=!quoted;
    }else if(!quoted&&char===separator)field();
    else if(!quoted&&(char==="\n"||char==="\r")){
      field();rows.push(row);row=[];
      if(char==="\r"&&text[i+1]==="\n")i++;
    }else value+=char;
  }
  if(rows.length<200&&(value||row.length||text.endsWith('"'))){field();rows.push(row);}
  return {rows,limited};
});
function toggleZoom() {
  zoom.value = zoom.value === 100 ? 200 : 100;
}
</script>

<template>
  <div v-if="failed" class="resource-notice ni-notice" role="alert">
    {{ failText || "文件不可用，可能已移动或超出当前工作区。" }}
    <NButton size="small" @click="load">重新读取</NButton>
  </div>

  <NSpin v-else-if="!info" size="small" class="ni-file-busy" />

  <section v-else class="resource-preview">
    <p v-if="planNotice" role="status" class="ni-notice">{{planNotice}}</p>
    <div class="resource-tools">
      <span class="resource-origin">{{originLabel}}</span>
      <div class="resource-actions">
        <GeneralChoice v-if="info.kind==='text'&&(isMarkdown||isHtml||isDelimited)" label="查看方式" :current="previewMode"
          :values="[['rendered','预览'],['source','源码']] as const" @change="value=>previewMode=value"/>
        <NTooltip v-if="source&&shell.canOpenPath"><template #trigger>
          <button class="btn btn-xs btn-ghost btn-icon-only" aria-label="用系统默认应用打开" :disabled="!!busy" @click="action('open')">
            <Glyph path="M14 3h7v7m0-7L10 14M10 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5" :size="14"/>
          </button>
        </template>用系统默认应用打开</NTooltip>
        <button type="button" class="btn btn-xs btn-ghost" :disabled="!!busy||(!source&&!!info.truncated)" @click="action('download')">
          <Glyph :path="GLYPHS.download" :size="13"/>下载
        </button>
      </div>
    </div>
    <div v-if="notice" role="alert" class="ni-notice">{{notice}}</div>
  <SheetPreview v-if="info.kind === 'spreadsheet' && sheetReader" :read="sheetReader" />

  <div v-else-if="info.kind === 'text'" class="ni-scroll ni-readable" :class="{'ni-html-body':isHtml && previewMode==='rendered' && info.content}">

    <small v-if="info.truncated" role="status">文件较大，仅显示部分内容。</small>
    <div v-if="isDelimited && previewMode==='rendered' && info.content" class="ni-delimited">
      <small v-if="table.limited" role="status">表格最多展示前 200 行、64 列，可切换到源码查看。</small>
      <table :aria-label="info.name">
        <thead><tr><th v-for="(value,i) in table.rows[0]" :key="i" scope="col">{{value}}</th></tr></thead>
        <tbody><tr v-for="(row,n) in table.rows.slice(1)" :key="n">
          <td v-for="(value,i) in row" :key="i">{{value}}</td>
        </tr></tbody>
      </table>
    </div>
    <div v-else-if="isMarkdown && previewMode === 'rendered' && info.content" class="ni-md-view">
      <CollabMarkdown :source="info.content" />
    </div>
    <iframe v-else-if="isHtml && previewMode === 'rendered' && info.content" class="ni-html-frame" sandbox="" :srcdoc="info.content" :title="info.name" />
    <pre v-else-if="info.content && codeLang && info.content.length < 120_000" class="md-code-pre" tabindex="0" :aria-label="info.name"><LiveCode :text="info.content" :language="codeLang" :highlight="highlight" /></pre>
    <pre v-else-if="info.content" tabindex="0" :aria-label="info.name">{{ info.content }}</pre>
    <span v-else role="status">空文件</span>
  </div>

  <DocumentReader
    v-else-if="isDoc && source"
    :source="source"
    :url="contentUrl"
    :kind="info.kind"
  />

  <div v-else-if="info.kind === 'image'" class="ni-scroll ni-media">
    <NButton size="small" @click="toggleZoom">{{ zoom === 100 ? "放大" : "适应窗口" }}</NButton>
    <button class="btn btn-ghost resource-image-open" :aria-label="'放大查看 '+info.name" :style="{width:zoom+'%'}" @click="openLightbox(contentUrl,info.name)">
      <img :alt="info.name" :src="contentUrl" style="width:100%">
    </button>
  </div>

  <div v-else-if="info.kind === 'video'" class="ni-scroll ni-media">
    <video controls preload="metadata" :src="contentUrl" />
  </div>

  <div v-else-if="info.kind === 'audio'" class="ni-scroll ni-media">
    <audio controls preload="metadata" :src="contentUrl" />
  </div>

  <div v-else class="resource-state">
    <strong>暂不支持此格式的内置预览</strong>
    <p>{{extLower==='doc'?'请将旧版 Word 文档另存为 DOCX 后查看。':['ppt','pps','pptm','ppsm'].includes(extLower)?'请使用外部应用打开，或另存为 PPTX 后预览。':'可下载文件后使用本地应用查看。'}}</p>
  </div>
  </section>
</template>

<style scoped>
.resource-tools {
  display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:6px 8px;
  padding:6px 12px; background:var(--bg-panel); border-bottom:1px solid var(--border-light,var(--border));
  font-size:12px; line-height:1.4;
}
.resource-origin { color:var(--text-3); font-size:11.5px; }
.resource-actions { display:inline-flex; align-items:center; flex-wrap:wrap; gap:4px; }
.resource-image-open { height:auto; min-width:0; padding:0; cursor:zoom-in; }
.resource-preview > .ni-scroll:has(> .ni-delimited) { padding-top:0; margin-top:8px; }
.ni-delimited table { border-spacing:0; width:100%; font-size:var(--fs-label); line-height:1.5; }
.ni-delimited :is(th,td) { text-align:start; padding:6px 10px; min-width:5em; max-width:28em; white-space:pre-wrap; overflow-wrap:anywhere; border-bottom:1px solid var(--border); }
.ni-delimited th { position:sticky; top:0; z-index:1; background:var(--bg-panel); font-weight:600; }
.ni-delimited tbody tr:hover { background:var(--bg-hover); }

.ni-md-view { padding: 12px 16px; }
.resource-preview > .ni-scroll { min-width:0; min-height:0; flex:1 1 0; }
.ni-html-body { display:flex; flex-direction:column; padding:0; overflow:hidden; }
.ni-html-body > small { flex:none; padding:4px 12px; }
.ni-html-frame { display:block; flex:1 1 0; width:100%; height:100%; min-height:0; border: none; background: #fff; }
</style>
