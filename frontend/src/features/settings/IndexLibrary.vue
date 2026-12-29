<script setup lang="ts">
import SettingIcon from "../../design/atoms/SettingIcon.vue";
import {iconGlyph} from "../../design/glyph";
const DatabaseIcon=()=>iconGlyph("database",15);
/** S17 工作区符号索引库：实时进度增量更新、检索防迟到覆盖，并按 BE-SYMBOL-DOMAIN-001 区分插件停用 404 不可用态。 */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { NButton, NInput, NProgress } from "naive-ui";
import { SettingChoice } from "../../design-support/namedSelect";
import { walkChoices } from "../../design-support/scopeRail";
import {
  STATUS_LABEL,
  fmtTime,
  isIndexBusy,
  isIndexDisabledError,
  patchProgress,
  progressText,
  resolveSearchTarget,
  type IndexHost,
  type SearchHit,
  type WorkspaceStat,
} from "../../core/indexLibrary";
import PrintGuide from "../../design/PrintGuide.vue";
import "../../plugins/indexLibrary.css";
import "../../design-support/index-register.css";

defineOptions({ name: "IndexLibrary" });

const props = defineProps<{
  host: IndexHost;
  path?: string;
}>();

const items = shallowRef<WorkspaceStat[]>([]);
const mode = ref<"all" | "busy" | "problem">("all");
const loading = ref(false);
const pending = ref("");
const searching = ref(false);
const failed = ref(false);
const disabledPlugin = ref(false);
const mutationFailed = ref(false);
const searchFailed = ref(false);
const target = ref<string | null>(null);
const query = ref("");
const hits = shallowRef<SearchHit[]>();

const isProblem = (row: WorkspaceStat) => row.status === "error" || row.exists === false || Boolean(row.error);
const progress = computed(() => items.value.filter((row) => isIndexBusy(row.status)));
const problems = computed(() => items.value.filter(isProblem));
const shown = computed(() => (mode.value === "all" ? items.value : mode.value === "busy" ? progress.value : problems.value));
const options = computed(() => items.value.filter((w) => w.enabled).map((w) => ({ label: w.name || w.workspace, value: w.workspace })));
const scopeFilters = computed(() => [
  ["all", "全部", items.value.length],
  ["busy", "进行中", progress.value.length],
  ["problem", "异常", problems.value.length],
] as const);
const actionsLocked = computed(() => failed.value || disabledPlugin.value);
const searchDisabled = computed(() => actionsLocked.value || !target.value || !query.value.trim() || searching.value);

let active = true;
let selection = 0;
let epoch = 0;
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
let cancelEvents: (() => void) | undefined;
let again = false;
let pollUntil=0;
let poll: ReturnType<typeof setTimeout> | undefined;

function refreshSoon() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    if (active) void load();
  }, 70);
}

async function load() {
  if (!active) return;
  if (loading.value) {
    again = true;
    return;
  }
  const initial = epoch;
  loading.value = true;
  try {
    const result = await props.host.read();
    if (!active) return;
    const current = new Map(items.value.map((item) => [item.workspace, item]));
    // 服务端慢读不得覆盖已经抵达的直播进度。末次事件会补读最终计数。
    items.value = result.workspaces.map((row) => {
      const now = current.get(row.workspace);
      return initial === epoch || !now ? row : { ...now, enabled: row.enabled, exists: row.exists };
    });
    target.value = resolveSearchTarget(target.value, items.value, props.path);
    failed.value = false;
    disabledPlugin.value = false;
  } catch (err) {
    if (active) {
      failed.value = true;
      disabledPlugin.value = isIndexDisabledError(err);
      if (disabledPlugin.value) {
        items.value = [];
        target.value = null;
      }
    }
  } finally {
    loading.value = false;
    clearTimeout(poll);
    if (active && (progress.value.length || Date.now()<pollUntil) && !disabledPlugin.value) {
      poll=setTimeout(()=>void load(),failed.value?3000:900);
    }
    if (again && active) {
      again = false;
      refreshSoon();
    }
  }
}

function onMessage(payload: unknown) {
  if (!active) return;
  const update = patchProgress(items.value, payload);
  if (!update) {
    refreshSoon();
    return;
  }
  ++epoch;
  items.value = update.items;
  if (update.settled) refreshSoon();
}

onMounted(() => {
  cancelEvents = props.host.events(onMessage);
  void load();
});

onBeforeUnmount(() => {
  active = false;
  ++selection;
  clearTimeout(refreshTimer);
  clearTimeout(poll);
  cancelEvents?.();
});

watch(() => props.path, (path) => {
  target.value = resolveSearchTarget(null, items.value, path);
});

watch([target, query, actionsLocked], () => {
  ++selection;
  hits.value = undefined;
  searching.value = false;
  searchFailed.value = false;
}, { flush: "sync" });


async function runAction(row: WorkspaceStat, method: "enable" | "disable" | "rebuild") {
  if (isRowLocked(row)) return;
  pending.value = row.workspace;
  mutationFailed.value = false;
  try {
    const result = await props.host[method](row.workspace);
    if (result.ok === false || result.error || result.submitted === false) throw new Error("操作未完成");
    if (method!=="disable")pollUntil=Date.now()+4500;
    if (active) await load();
  } catch (err) {
    if (active) {
      mutationFailed.value = true;
      if (isIndexDisabledError(err)) disabledPlugin.value = true;
    }
  } finally {
    if (active) pending.value = "";
  }
}

async function search() {
  const id = target.value;
  const q = query.value.trim();
  if (!id || searchDisabled.value || !options.value.some((o) => o.value === id)) return;
  const ticket = ++selection;
  searching.value = true;
  searchFailed.value = false;
  hits.value = undefined;
  try {
    const result = await props.host.search(id, q);
    if (active && ticket === selection) hits.value = result.hits;
  } catch (err) {
    if (active && ticket === selection) {
      if (isIndexDisabledError(err)) disabledPlugin.value = true;
      searchFailed.value = true;
    }
  } finally {
    if (active && ticket === selection) searching.value = false;
  }
}

function onSearchKeydown(e: KeyboardEvent) {
  if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) void search();
}

function isRowLocked(item: WorkspaceStat) {
  return actionsLocked.value || Boolean(pending.value) || item.exists === false || !item.workspace.trim() ||
    !items.value.some((row) => row.workspace === item.workspace);
}
</script>

<template>
  <div class="wb-index sc-page" data-native-settings="index">
    <Teleport defer to="#native-page-actions">
      <NButton size="small" secondary :disabled="loading" @click="void load()"><SettingIcon name="reload"/>{{ loading ? "刷新中…" : "刷新" }}</NButton>
    </Teleport>
    <div class="sched-note">为每个工作目录单独开启代码符号索引（默认关闭）。开启后会自动建立并持续更新，AI 在会话中即可用 symbol_search / outline 快速定位函数、类与文件结构，改动文件后索引会自动增量更新。</div>
    <section class="ui-section">
      <div class="ui-section-head"><h2 class="ui-section-title">工作区索引</h2></div>
      <div v-if="items.length>8 || mode!=='all'" class="scope-rail" role="group" aria-label="按工作区状态筛选" @keydown="walkChoices">
        <NButton
          v-for="[key, text, count] in scopeFilters"
          :key="key"
          size="small"
          quaternary
          :aria-pressed="mode === key"
          @click="mode = key"
        >
          {{ text }}<span class="scope-count">{{ count }}</span>
        </NButton>
      </div>

      <p v-if="items.length && !shown.length && !failed && !loading" role="status">
        {{ mode === "busy" ? "没有正在更新的索引。" : "没有异常的索引。" }}
      </p>

      <p v-if="disabledPlugin" role="alert" data-index-error="disabled">
        符号索引能力当前已停用或不可用，不代表项目已创建索引，且不影响会话及其他功能。
      </p>
      <p v-else-if="failed" role="alert" data-index-error="error">无法获取索引状态，请刷新。上次列表仅供查看。</p>

      <p v-if="mutationFailed && !disabledPlugin" role="alert">索引操作未完成，请确认项目状态后重试。</p>

      <div v-if="shown.length" class="idx-list sc-list">
      <div
        v-for="item in shown"
        :key="item.workspace"
        class="idx-item sc-row"
        :data-issue="isProblem(item)"
        :data-busy="isIndexBusy(item.status)"
      >
        <span class="sc-tile"><DatabaseIcon/></span>
        <div class="idx-item-main sc-row-main">
          <div class="idx-item-title"><span class="idx-dot" :class="item.status"/><span class="idx-name">{{ item.name || item.workspace }}</span>
          <span class="idx-badge" :class="item.status">{{ STATUS_LABEL[item.status] || item.status }}</span>
          <span v-if="item.exists === false" class="wi-error">目录不存在</span></div>
          <div class="idx-item-desc"><span class="idx-path sc-mono">{{ item.workspace }}</span></div>
          <div v-if="isIndexBusy(item.status)" class="wi-progress">
            <NProgress type="line" :percentage="Math.max(0, Math.min(100, item.progress || 0))" :height="5" />
            <p>{{ progressText(item) }}</p>
          </div>
          <p v-else>{{ item.files }} 个文件 · {{ item.symbols }} 个符号 · 更新于 {{ fmtTime(item.last_updated) }}</p>
          <p v-if="item.error" role="alert">{{ item.error }}</p>
        </div>
        <div class="wi-commands">
          <NButton
            size="small"
            secondary
            :disabled="isRowLocked(item)"
            @click="void runAction(item, item.enabled ? 'disable' : 'enable')"
          >
            {{ pending === item.workspace ? "处理中…" : item.enabled ? "关闭索引" : "开启索引" }}
          </NButton>
          <NButton
            v-if="item.enabled"
            size="small"
            secondary
            :disabled="isIndexBusy(item.status) || isRowLocked(item)"
            @click="void runAction(item, 'rebuild')"
          >
            {{ isIndexBusy(item.status) ? "重建中…" : "重建" }}
          </NButton>
        </div>
      </div>

      </div>
      <div v-if="!items.length && !loading && !failed && !disabledPlugin" class="idx-list sc-list">
      <PrintGuide kind="index"
        label="暂无项目"
        detail="创建项目后即可在此开启索引"
      /></div>
    </section>
    <section class="ui-section wi-lookup">
      <div class="ui-section-head"><h2 class="ui-section-title">符号检索预览</h2></div>
      <div class="ui-card is-flush"><div class="idx-search">
      <div class="wi-search idx-search-row">
        <SettingChoice
          :config="{
            value: target,
            options,
            disabled: actionsLocked || !options.length,
            'aria-label': '检索目标索引库',
            placeholder: disabledPlugin ? '索引服务已停用' : failed ? '请先刷新索引目录' : '请选择',
            filterable: true,
            onUpdateValue: (v: string) => { target = v; },
          }"
        />
        <NInput
          :value="query"
          placeholder="函数名或类名"
          :disabled="actionsLocked"
          :input-props="{ 'aria-label': '检索符号' }"
          clearable
          @update:value="(v: string) => { query = v; }"
          @keydown="onSearchKeydown"
        />
        <NButton size="small" type="primary" :disabled="searchDisabled" @click="void search()"><SettingIcon name="search"/>{{ searching ? "检索中…" : "检索" }}</NButton>
      </div>
      <p v-if="!options.length && !actionsLocked" class="idx-hint">先开启至少一个项目的索引，然后即可检索符号。</p>
      <p v-if="searchFailed" role="alert">
        {{ disabledPlugin ? "符号索引能力当前已停用或不可用，无法执行检索。" : "检索失败，请重试。" }}
      </p>
      <p v-if="hits" role="status">{{ hits.length ? `找到 ${hits.length} 项` : "未找到匹配符号" }}</p>
      <div v-for="(hit, idx) in hits ?? []" :key="idx" class="wi-hit">
        <strong>{{ hit.name }}</strong>
        <span>{{ hit.kind }}</span>
        <code>{{ hit.file_path }}:{{ hit.line_start }}-{{ hit.line_end }}</code>
      </div>
      </div></div>
    </section>

  </div>
</template>
