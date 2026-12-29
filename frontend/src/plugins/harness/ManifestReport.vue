<script setup lang="ts">
import { ref } from "vue";
import { NCollapseTransition, NTag } from "naive-ui";
import type { readManifest } from "./inspect";
const {report}=defineProps<{report:ReturnType<typeof readManifest>}>();
const depsOpen=ref(false);
</script>

<template>
  <article aria-label="清单检查结果" class="summary">
    <header>
      <strong>{{ report.name }}</strong>
      <span>{{ report.version }} · {{ report.kinds.join("、") }}</span>
    </header>
    <div class="versions" aria-label="DSH 版本要求">
      <div v-for="row in report.compatibility" :key="row.target" class="version">
        <NTag size="small" :bordered="false" :type="row.missing.length?'warning':'default'">{{ row.target }}</NTag>
        <span v-if="row.missing.length">未满足 {{ row.missing.join("、") }}</span>
        <span v-else>{{ report.rules.length?"版本声明相容，未执行":"未声明版本限制，未执行" }}</span>
      </div>
    </div>
    <p v-if="report.react">检测到 React 依赖。原版界面需要适配，不能在当前工作台直接运行。</p>
    <p v-else-if="report.web">可读取客户端声明。运行原包前仍需单独适配和审核。</p>
    <p v-else-if="report.kinds.includes('其他平台客户端')">当前工作台不支持这个客户端平台。</p>
    <template v-if="report.layers.length">
      <div>
        <strong>配置层顺序</strong>
        <p class="note">只列出清单中的声明，不解析引用文件，也不改写本机配置。</p>
      </div>
      <p v-if="report.platforms.length">适用平台：{{ report.platforms.join("、") }}</p>
      <div v-for="group in [{title:'配置包引用',entries:report.bundles},{title:'补丁文件',entries:report.patches}]" :key="group.title">
        <template v-if="group.entries.length">
          <span v-if="report.bundles.length&&report.patches.length">{{ group.title }}</span>
          <ol><li v-for="(entry,i) in group.entries" :key="i"><code>{{ entry }}</code></li></ol>
        </template>
      </div>
    </template>
    <section v-if="report.contracts.length">
      <strong>相关的本机适配</strong>
      <p class="note">仅供对照。同名模块或依赖声明不会获得权限。</p>
      <dl>
        <template v-for="row in report.contracts" :key="row.module">
          <dt>{{ row.area }} <span>{{ row.relation }}</span></dt>
          <dd>{{ row.local }}</dd>
        </template>
      </dl>
    </section>
    <div v-if="report.capabilities.length||report.rules.length" class="deps">
      <button type="button" class="deps-toggle" :aria-expanded="depsOpen" @click="depsOpen=!depsOpen">
        <span class="deps-caret" :class="{'is-open':depsOpen}" aria-hidden="true">›</span>
        <span>查看版本和依赖声明</span>
      </button>
      <NCollapseTransition :show="depsOpen">
        <div class="deps-body">
          <p v-if="report.rules.length">版本要求：{{ report.rules.map(([key,value])=>key+' '+value).join("、") }}</p>
          <p v-if="report.inject.length">请求的模块：{{ report.inject.join("、") }}</p>
          <p v-if="report.external.length">外部依赖：{{ report.external.join("、") }}</p>
        </div>
      </NCollapseTransition>
    </div>
  </article>
</template>

<style scoped>
.summary,header,.versions {display:grid;grid-template-columns:minmax(0,1fr);gap:10px;min-width:0}
.summary {padding:14px 0 0;border-top:1px solid var(--border);overflow-wrap:anywhere}
header {gap:2px}
header strong {font-size:1.08em}
header span,.note,dd,dt span {color:var(--text-2)}
p,ol,dl,dd {margin:0}
ol {padding-inline-start:22px}
.version {display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 10px}
.versions {gap:6px}
code {font:inherit;font-family:var(--font-mono);font-size:.94em}
dt {margin-top:8px;font-weight:500}
dt span {font-size:.92em;font-weight:400}
.deps-toggle {display:inline-flex;align-items:center;gap:6px;padding:2px 0;border:0;background:transparent;color:inherit;font:inherit;cursor:pointer}
.deps-toggle:focus-visible {outline:2px solid var(--accent);outline-offset:2px;border-radius:var(--r-md)}
.deps-caret {display:inline-block;transition:transform var(--dur-fast,150ms) ease}
.deps-caret.is-open {transform:rotate(90deg)}
.deps-body p {margin-top:6px}
</style>
