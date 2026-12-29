<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { NButton } from "naive-ui";
import CodeAction from "./CodeAction.vue";
import Glyph from "../design/atoms/Glyph.vue";
import CodePreview from "./CodePreview.vue";
import NativeCopyText from "./NativeCopyText.vue";
import { LiveCode } from "../plugins/liveCode";
import { highlight } from "./highlight";

const props = defineProps<{ source: string; language: string; meta?:string; en?: boolean; sourceOnly?:boolean }>();

const isMermaid = computed(() => !props.sourceOnly && /^(mermaid|mmd)$/i.test(props.language.trim()));
const mode = ref<"diagram" | "code">("diagram");
const live=inject("streaming-markup",ref(false));
const lang=computed(()=>props.language.toLowerCase().trim());
const auto=computed(()=>!props.sourceOnly && (/^(html-preview|interactive-html|chatcoder-ui)$/.test(lang.value)
  || (/^html?$/.test(lang.value) && /\bpreview\b/i.test(props.meta || ""))));
const previewable=computed(()=>!props.sourceOnly && (auto.value || /^(html?|svg)$/.test(lang.value)));
const showPreview=ref(auto.value);
const override=ref<boolean>();
const defaultWrap=ref(typeof document!=="undefined" && document.documentElement.dataset.codeWrap==="on");
const wrap=computed(()=>override.value ?? defaultWrap.value);
const lines=computed(()=>props.source ? props.source.replace(/\r?\n$/,"").split("\n").length : 0);
watch([lang,auto],()=>{ showPreview.value=auto.value; mode.value="diagram"; });
const svgHtml = ref("");
const failed = ref(false);
const canvas=computed(()=>!live.value && (isMermaid.value ? mode.value==="diagram" && !!svgHtml.value : previewable.value && showPreview.value));
let renderSeq = 0;
let timer: number | undefined;
let themeObs: MutationObserver | undefined;
const themeTick = ref(0);

async function renderMermaid() {
  if (!isMermaid.value) return;
  const text = props.source.trim();
  if (!text) { svgHtml.value = ""; return; }
  const seq = ++renderSeq;
  try {
    const mod = await import("@mermaid");
    const mermaid = mod.default ?? mod;
    const isDark = typeof document !== "undefined" && document.documentElement.dataset.theme === "dark";
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: isDark ? "dark" : "neutral",
      themeVariables:{background:"transparent"},fontFamily:"var(--font-sans, sans-serif)",suppressErrorRendering:true,
    });
    const id = `cc-mmd-${seq}-${Math.random().toString(36).slice(2, 8)}`;
    const out = await mermaid.render(id, text);
    if (seq !== renderSeq) return;
    svgHtml.value = typeof out?.svg === "string" ? out.svg : "";
    failed.value = !svgHtml.value;
  } catch {
    if (seq === renderSeq) {
      failed.value = true;
      svgHtml.value = "";
    }
  }
}

watch(
  () => [props.source, isMermaid.value, mode.value, themeTick.value,live.value] as const,
  ([, mmd, m]) => {
    window.clearTimeout(timer);
    renderSeq++;
    svgHtml.value=""; failed.value=false;
    if (live.value || !mmd || m !== "diagram") return;
    timer = window.setTimeout(() => void renderMermaid(), 180);
  },
  { immediate: true },
);

onMounted(() => {
  if (typeof MutationObserver === "undefined" || typeof document === "undefined") return;
  themeObs = new MutationObserver(records => {
    defaultWrap.value=document.documentElement.dataset.codeWrap==="on";
    if(!records.some(r=>r.attributeName==="data-theme"))return;
    if (isMermaid.value && mode.value === "diagram") themeTick.value++;
  });
  themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme","data-code-wrap"] });
});

onBeforeUnmount(() => {
  renderSeq++;
  window.clearTimeout(timer);
  themeObs?.disconnect();
  themeObs = undefined;
});
</script>

<template>
  <div class="md-code-block ntr-code" :class="{'is-preview': canvas}" role="region" :aria-label="language || (en?'Code':'代码块')">
    <CodePreview v-if="canvas" :svg="isMermaid?svgHtml:undefined" :html="previewable?source:undefined" :en="en" @source="mode='code';showPreview=false">
      <NativeCopyText :text="source" :en="en"/>
    </CodePreview>
    <template v-else>
      <div class="md-code-head ntr-code-head">
        <span v-if="sourceOnly" class="md-code-lang"><Glyph name="code" :size="15"/><span>{{language || (en?'Code':'代码')}}</span></span>
        <span v-else class="md-code-lang">{{language || (en?'Text':'文本')}} <span v-if="lines" class="md-code-lang-meta">· {{lines}} {{en?'lines':'行'}}</span></span>
        <div class="md-code-actions ntr-code-ops">
          <NButton v-if="!live && (isMermaid || previewable)" size="tiny" quaternary @click="mode='diagram';showPreview=true;themeTick++">
            {{ failed ? (en?'Retry':'重试') : isMermaid ? (en?'Diagram':'图表') : (en?'Preview':'预览') }}
          </NButton>
          <CodeAction :icon="wrap?'wrap':'nowrap'" :active="wrap" :label="wrap?(en?'Disable wrapping':'关闭自动换行'):(en?'Wrap lines':'开启自动换行')" @click="override=!wrap"/>
          <NativeCopyText :text="source" :en="en"/>
        </div>
      </div>
      <small v-if="failed" role="status">{{en?'Diagram could not be rendered. Showing source.':'图表解析失败，已显示源码。'}}</small>
      <pre class="md-code-pre" tabindex="0" :style="{whiteSpace:wrap?'pre-wrap':'pre',overflowWrap:wrap?'anywhere':'normal'}"><LiveCode v-if="language && source.length < 48_000" :text="source" :language="language" :highlight="highlight"/><code v-else>{{ source }}</code></pre>
    </template>
  </div>
</template>

<style scoped>
.ntr-code-head{flex-wrap:wrap;gap:4px}
.ntr-code-head>span{font-family:var(--font-mono);font-size:12px;overflow-wrap:anywhere}
.ntr-code-head>span span{color:var(--text-3)}
.ntr-code-ops{margin-inline-start:auto;display:inline-flex;align-items:center;gap:4px}
.ntr-code.is-preview,.is-preview :deep(.ntr-code-head){border-color:transparent;background:transparent}
.ntr-code>small{display:block;padding:8px 12px;color:var(--text-2)}
</style>
