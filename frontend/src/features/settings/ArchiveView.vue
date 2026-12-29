<script setup lang="ts">
import SettingIcon from "../../design/atoms/SettingIcon.vue";
/** S20 归档恢复设置页：项目/会话检索分组、批量恢复、基于 expected_scope 令牌的双步永久清理确认与 409 范围变更保护。 */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { NButton, NCheckbox, NDropdown, NInput, NModal, NPagination } from "naive-ui";
import {
  archivePlan,
  archiveRows,
  checkedArchiveScope,
  released,
  restoreDisplay,
  verifyArchiveRestores,
  type RestoreAccess,
  type ArchiveHost,
  type ArchiveScope,
  type Batch,
  type Entry,
  type Snapshot,
} from "../../core/archive";
import { ApiError } from "../../../../client/src/api/client.transport";
import ArchiveLabel from "../../design/ArchiveLabel.vue";
import PrintGlyph from "../../design/PrintGlyph.vue";
import PrintGuide from "../../design/PrintGuide.vue";
import "../../plugins/archive.css";
import "../../design/collectionDesk.css";

defineOptions({ name: "ArchiveView" });
const props = defineProps<{ host: ArchiveHost }>();

type ConfirmedScope = { ids: Batch; names: string; preview: ArchiveScope };
const size = 40;
const scopes = [["all", "全部"], ["projects", "项目"], ["sessions", "会话"]] as const;
type Scope = typeof scopes[number][0];

const detail = (e: unknown) => (e instanceof Error ? e.message : "请重新检查服务状态。");

const data = shallowRef<Snapshot>({ projects: [], sessions: [] });
const selected = shallowRef(new Set<string>());
const query = ref("");
const page = ref(1);
const scope = ref<Scope>("all");
const status = ref("");
const warning = ref("");
const loadFailed = ref(false);
const busy = ref(false);
const dialog = shallowRef<ConfirmedScope>();
let alive = true;

type RestoreOwner={host:ArchiveHost; controller:AbortController; access:RestoreAccess; reported:boolean};
const deferredRestores=shallowRef(new Set<string>());
let restoring:RestoreOwner|undefined;
let unwatchRestore:undefined|(()=>void);

function invalidateRestore() {
  if (!restoring || restoring.controller.signal.aborted) return;
  restoring.controller.abort();
  if (!restoring.reported) {
    status.value="";
    warning.value="";
  }
}
watch(()=>props.host,host=>{
  invalidateRestore();
  unwatchRestore?.();
  unwatchRestore=host.watchRestoreScope(invalidateRestore);
},{immediate:true,flush:"sync"});

function beginRestore() {
  const host=props.host, controller=new AbortController();
  const owner:RestoreOwner={host,controller,reported:false,access:{signal:controller.signal,
    current:()=>alive && restoring===owner && props.host===host && !controller.signal.aborted}};
  restoring=owner;
  return owner;
}
function endRestore(owner:RestoreOwner) {
  if(restoring!==owner)return;
  restoring=undefined;
  owner.controller.abort();
  if(alive)busy.value=false;
}

const all = computed(() => archiveRows(data.value, props.host.relative));
// 只对已有快照分组，不向后端重复取数，也不改变归档与恢复的核对范围。
const visible = computed(() => {
  const q = query.value.trim().toLowerCase();
  const matched = q ? all.value.filter((row) => row.search.includes(q)) : all.value;
  const projects: Entry[] = [];
  const sessions: Entry[] = [];
  for (const row of matched) (row.project ? projects : sessions).push(row);
  return { all: matched, projects, sessions };
});
const matches = computed(() => visible.value[scope.value]);
const checked = computed(() => matches.value.filter((row) => selected.value.has(row.key)));
const every = computed(() => checked.value.length > 0 && checked.value.length === matches.value.length);
const locks = computed(() => busy.value || loadFailed.value || Boolean(dialog.value));
const batchDisabled = computed(() => locks.value || !checked.value.length);
const restoreDisabled = computed(() => batchDisabled.value || checked.value.some(row=>deferredRestores.value.has(row.key)));

const pageRows = computed(() => matches.value.slice((page.value - 1) * size, page.value * size));
const groupedRows = computed(() => {
  const projectGroup = pageRows.value.filter((row) => row.project);
  const sessionGroup = pageRows.value.filter((row) => !row.project);
  const sections: Array<{ key: "projects" | "sessions"; glyph: "project" | "chat"; title: string; rows: Entry[] }> = [];
  if (projectGroup.length) sections.push({ key: "projects", glyph: "project", title: "归档项目", rows: projectGroup });
  if (sessionGroup.length) sections.push({ key: "sessions", glyph: "chat", title: "归档会话", rows: sessionGroup });
  return sections;
});

const modalContent = computed(() => {
  const plan = dialog.value;
  if (!plan) return "";
  const p = plan.preview;
  return `已选：${plan.names}。将连同 ${p.projects} 个项目（含 ${p.linked_projects} 个附属工作树项目）、`
    + `${p.main_sessions} 个主会话（其中 ${p.active_main_sessions} 个未归档）及 ${p.related_sessions} 个关联子会话、`
    + "消息、轮次、任务、工作流、协作记录和附件一起永久删除。"
    + "项目目录中的代码文件不受影响。此操作不可恢复。";
});

function accept(snapshot: Snapshot) {
  data.value = snapshot;
  loadFailed.value = false;
  const keep = new Set(checked.value.map((row) => row.key));
  selected.value = keep;
  page.value = Math.max(1, Math.min(page.value, Math.ceil(matches.value.length / size)));
}

async function load() {
  if (!alive) return;
  try {
    const fresh = await props.host.read();
    if (alive) accept(fresh);
  } catch {
    if (alive) loadFailed.value = true;
  }
}

async function refresh() {
  if (busy.value || dialog.value) return;
  busy.value = true;
  status.value = "";
  warning.value = "";
  if (!deferredRestores.value.size) {
    await load();
    busy.value = false;
    return;
  }
  const owner=beginRestore();
  const {access,host}=owner;
  try {
    const fresh=restoreDisplay(await host.readRestore(access));
    if (!access.current()) return;
    if (!fresh) { loadFailed.value=true; return; }
    accept(fresh);
    // This only resets the local review gate. It never retrospectively calls
    // a write successful or retries it for an item that remains archived.
    deferredRestores.value=new Set();
  } catch {
    if (access.current()) loadFailed.value=true;
  } finally { endRestore(owner); }
}

onMounted(() => {
  window.addEventListener("pagehide",invalidateRestore);
  void refresh();
});
onBeforeUnmount(() => {
  alive = false;
  invalidateRestore();
  unwatchRestore?.();
  window.removeEventListener("pagehide",invalidateRestore);
});

function changeQuery(value: string) {
  if (busy.value || dialog.value) return;
  page.value = 1;
  query.value = value;
  selected.value = new Set();
  status.value = "";
  warning.value = "";
}

function switchScope(key: Scope) {
  if (locks.value || key === scope.value) return;
  page.value = 1;
  selected.value = new Set();
  scope.value = key;
}

// 方向键只预览落点。真正改变筛选会清空勾选，须由 Enter、空格或单击明确确认。
function scopeKeys(event: KeyboardEvent) {
  if (
    event.defaultPrevented || event.isComposing || event.keyCode === 229 || locks.value
    || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey
    || !(event.currentTarget instanceof HTMLElement) || !(event.target instanceof HTMLElement)
  ) return;
  const controls = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-filter]:enabled"));
  const index = controls.indexOf(event.target as HTMLButtonElement);
  if (index < 0) return;
  let next = index;
  if (event.key === "Home") next = 0;
  else if (event.key === "End") next = controls.length - 1;
  else if (event.key === "ArrowLeft") next = (index + controls.length - 1) % controls.length;
  else if (event.key === "ArrowRight") next = (index + 1) % controls.length;
  else return;
  event.preventDefault();
  event.stopPropagation();
  controls[next]?.focus();
}

function searchKeys(event: KeyboardEvent) {
  if (
    event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.key !== "Escape"
    || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || !(event.target instanceof HTMLInputElement)
    || busy.value || dialog.value || !query.value
  ) return;
  event.preventDefault();
  event.stopPropagation();
  changeQuery("");
}

function toggleKey(key: string) {
  if (locks.value) return;
  const copy = new Set(selected.value);
  if (!copy.delete(key)) copy.add(key);
  selected.value = copy;
}

function toggleAll() {
  if (locks.value) return;
  selected.value = every.value ? new Set() : new Set(matches.value.map((row) => row.key));
}

async function refreshSidebar() {
  try {
    await props.host.refresh();
  } catch {
    warning.value += " 侧栏暂未刷新，请重新检查。";
  }
}

async function restore(rows: Entry[], open = false) {
  if (locks.value || !rows.length || rows.some(row=>deferredRestores.value.has(row.key))) return;
  const original=data.value, owner=beginRestore();
  const {host,access}=owner;
  busy.value = true;
  status.value = "正在恢复并核对…";
  warning.value = "";
  const pending=new Set(deferredRestores.value);
  for (const row of rows) pending.add(row.key);
  deferredRestores.value=pending;
  try {
    const result=await verifyArchiveRestores(original,rows,host,access);
    if (!result || !access.current()) return;
    owner.reported=true;
    if (result.display) accept(result.display);
    else loadFailed.value=true;
    for (const key of result.confirmed.keys()) pending.delete(key);
    deferredRestores.value=new Set(pending);
    status.value=result.confirmed.size?("已恢复 "+result.confirmed.size+" 项，状态已核对。"):"";
    if(result.unknown.size)warning.value=result.unknown.size+" 项恢复结果未核对。请先刷新核对，不要重复恢复。";
    if(!result.confirmed.size) return;
    try { await host.refresh(); }
    catch { if(access.current())warning.value+=" 侧栏暂未刷新，请重新检查。"; }
    if (!access.current() || !open || rows.length!==1) return;
    const expected=result.confirmed.get(rows[0].key);
    if (!expected || expected.project) return;
    if (!result.openable.has(expected.key)) {
      warning.value="已恢复，但目标项目未核对，未打开会话。";
      return;
    }
    try { host.open(expected,access.current); }
    catch(e) { if(access.current())warning.value="已恢复，但未打开："+detail(e); }
  } finally { endRestore(owner); }
}

async function preparePurge() {
  if (locks.value || !checked.value.length) return;
  warning.value = "";
  status.value = "正在核对删除范围…";
  busy.value = true;
  try {
    const { ids, names } = archivePlan(data.value, checked.value);
    const preview = checkedArchiveScope(await props.host.preview(ids));
    if (alive) dialog.value = { ids, names, preview };
  } catch (e) {
    if (alive) warning.value = `未删除。${detail(e)}`;
  } finally {
    status.value = "";
    busy.value = false;
  }
}

async function confirmPurge() {
  const prior = dialog.value;
  if (!prior || busy.value || !alive) return false;
  busy.value = true;
  try {
    const result = await props.host.purge(prior.ids, prior.preview.scope);
    if (!result.ok) throw Error("服务未确认成功。");
    status.value = `已永久删除 ${result.deleted_projects} 个项目、${result.deleted_sessions} 个会话${result.compacted ? released(result.freed_bytes) : ""}。`;
    selected.value = new Set();
  } catch (e) {
    // Rust 在写事务内核对范围。明确的冲突未删除，断线等未知结果不自动重发。
    warning.value = `${e instanceof ApiError && e.status === 409 ? "未删除。" : "删除结果未确认，请勿直接重试。"}${detail(e)}`;
  } finally {
    dialog.value = undefined;
    if (alive) {
      await refreshSidebar();
      await load();
    }
    busy.value = false;
  }
  return false;
}

function closeDialog() {
  if (!busy.value) dialog.value = undefined;
}

function rowAriaLabel(row: Entry) {
  return (row.project ? "项目 " : "会话 ") + row.title;
}
</script>

<template>
  <div class="wb-archive ui-card is-flush" :aria-busy="busy">
    <div class="ar-tools" @keydown.capture="searchKeys">
      <NInput
        :value="query"
        placeholder="按名称搜索归档…"
        clearable
        :input-props="{ 'aria-label': '搜索归档', 'aria-keyshortcuts': 'Escape' }"
        :disabled="busy"
        @update:value="changeQuery"
      ><template #prefix><SettingIcon name="search" :size="13"/></template></NInput>
    <div class="ar-actions ar-selection" :data-selected="checked.length > 0">
      <span role="status">已选 {{ checked.length }} 项</span>
      <NButton size="small" quaternary :disabled="locks || !matches.length" @click="toggleAll">
        {{ every ? "取消全选" : "全选当前" }}
      </NButton>
      <NButton size="small" quaternary :disabled="restoreDisabled" @click="void restore(checked)"><SettingIcon name="undo"/>批量恢复</NButton>
      <NDropdown trigger="click" placement="bottom-end"
        :options="[{ key: 'purge', label: '批量删除', disabled: batchDisabled, props: batchDisabled ? undefined : { style: 'color: var(--error)' } }]"
        @select="k => { if (k === 'purge') void preparePurge(); }">
        <NButton class="ar-more" size="small" quaternary aria-label="更多归档操作" :disabled="batchDisabled"><SettingIcon name="more" :size="16"/></NButton>
      </NDropdown>
    </div>
      <Teleport defer to="#native-page-actions">
        <NButton :disabled="busy || Boolean(dialog)" @click="void refresh()"><SettingIcon name="reload"/>刷新</NButton>
      </Teleport>
    </div>

    <div
      v-if="visible.all.length" class="ar-filter"
      role="group"
      aria-label="归档类型"
      :data-many="visible.all.length >= 100"
      @keydown="scopeKeys"
    >
      <NButton
        v-for="[key, label] in scopes"
        :key="key"
        size="small"
        attr-type="button"
        :disabled="locks"
        :aria-pressed="scope === key"
        :data-filter="key"
        :type="scope === key ? 'primary' : 'default'"
        :quaternary="scope !== key"
        @click="switchScope(key)"
      >
        {{ label }}<span>{{ visible[key].length }}</span>
      </NButton>
    </div>



    <p v-if="status" role="status">{{ status }}</p>
    <p v-if="warning" role="alert">{{ warning }}</p>
    <p v-if="loadFailed" role="alert">未能刷新归档，操作已暂停。请点击刷新。</p>

    <template v-if="!pageRows.length && !loadFailed">
      <p v-if="busy" role="status">正在读取归档…</p>
      <PrintGuide
        v-else-if="scope !== 'all' && visible.all.length"
        kind="archive"
        :label="scope === 'projects' ? '没有匹配的归档项目。' : '没有匹配的归档会话。'"
        detail="切换到「全部」可查看其他匹配项。"
        status
      />
      <PrintGuide
        v-else-if="query"
        kind="search"
        label="没有匹配项。可清空搜索重新查看。"
        detail="也可以按路径或会话编号查找。"
        status
      />
      <PrintGuide
        v-else
        kind="archive"
        label="暂无归档的项目或会话"
        detail="归档后的内容会收在这里，随时可以恢复"
        status
      />
    </template>

    <NPagination
      v-if="matches.length > size"
      :page="page"
      :item-count="matches.length"
      :page-size="size"
      :page-slot="5"
      :disabled="locks"
      size="small"
      @update:page="(n: number) => { page = n; }"
    />

    <section v-for="group in groupedRows" :key="group.key">
      <h3><PrintGlyph :name="group.glyph" :size="17" />{{ group.title }}</h3>
      <ul>
        <li
          v-for="row in group.rows"
          :key="row.key"
          class="ar-row"
          :data-selected="selected.has(row.key)"
        >
          <NCheckbox
            :checked="selected.has(row.key)"
            :disabled="locks"
            :aria-label="`选择${rowAriaLabel(row)}`"
            @update:checked="toggleKey(row.key)"
          />
          <ArchiveLabel :name="row.title" :info="row.info" :row="row.key" />
          <small v-if="!busy && deferredRestores.has(row.key)" data-restore-state="unverified">待刷新核对</small>
          <div class="ar-actions">
            <NButton
              size="small"
              tertiary
              :disabled="locks || deferredRestores.has(row.key)"
              :aria-label="`恢复${rowAriaLabel(row)}`"
              @click="void restore([row])"
            ><SettingIcon name="undo"/>恢复</NButton>
            <NButton
              v-if="!row.project"
              size="small"
              :disabled="locks || deferredRestores.has(row.key)"
              :aria-label="`恢复并打开 ${row.title}`"
              @click="void restore([row], true)"
            ><SettingIcon name="undo"/>恢复并打开</NButton>
          </div>
        </li>
      </ul>
    </section>

    <NModal
      v-if="dialog"
      :show="true"
      preset="dialog"
      type="error"
      title="永久删除归档项？"
      :content="modalContent"
      :positive-text="busy ? '正在核对…' : '永久删除'"
      negative-text="取消"
      :closable="!busy"
      :mask-closable="!busy"
      :close-on-esc="!busy"
      :negative-button-props="{ disabled: busy }"
      :positive-button-props="{ loading: busy, type: 'error' }"
      @positive-click="confirmPurge"
      @negative-click="closeDialog"
      @update:show="(value: boolean) => { if (!value) closeDialog(); }"
    />
  </div>
</template>
