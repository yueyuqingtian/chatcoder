<script setup lang="ts">
import SettingIcon from "../../design/atoms/SettingIcon.vue";
import GeneralChoice from "./GeneralChoice.vue";
/** S07 记忆管理设置页：三层作用域筛选、候选确认、跨作用域升降级、变更冲突复核与逐条停止删除。 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import { NButton, NCheckbox, NInput, NModal, NPagination, NSwitch, NTag } from "naive-ui";
import {
  confirmRows,
  level,
  memoryGroupStart,
  options,
  ordered,
  removeChecked,
  scopes,
  size,
  textSize,
  type Counts,
  type Entry,
  type Filter,
  type Level,
  type MemoryHost,
  type MemoryPreference,
} from "../../core/memory";

import PrintGuide from "../../design/PrintGuide.vue";
import {makeManualMemoryIntent,ManualMemoryNotSent,memoryManualAck,prepareManualMemory,verifyManualMemory,
  type ManualMemoryCurrent,type ManualMemoryPlan,type ManualMemoryPort} from "../../core/memoryManual";
import "../../plugins/memory.css";
import "../../design/collectionDesk.css";

defineOptions({ name: "MemoryView" });
const props = defineProps<{ host: MemoryHost }>();

const labels: Record<Filter, string> = { all: "全部", session: "会话", project: "项目", global: "全局" };
const filterKeys: Filter[] = ["all", ...scopes];
const kindNames = new Map([["fact", "事实"], ["convention", "约定"], ["pitfall", "踩坑"], ["decision", "决策"]]);
const prompt: Record<Level, string> = {
  session: "仅在来源会话中生效，30 天后过期。",
  project: "该项目内的其他对话也可使用这条记忆，长期保留。",
  global: "所有项目都可使用这条记忆，长期保留。",
};

type ManualAction = { kind: "edit"; row: Entry } | { kind: "move"; row: Entry; scope: Level };
type Action = ManualAction | { kind: "delete"; rows: Entry[]; back?: Entry };
type ManualOpening={op:ManualAction;current?:ManualMemoryCurrent;hint?:string};
type PendingManual={opening:ManualOpening;io:ManualMemoryPort;plan:ManualMemoryPlan;acknowledged:boolean;draft:string};
const pendingManualLimit=8;

const preference = shallowRef<MemoryPreference>();
const prefLoading = ref(false);
const prefFailure = ref<"read"|"write">();
const candidate = ref(true);
const filter = ref<Filter>("all");
const search = ref("");
const page = ref(1);
const rows = shallowRef<Entry[]>([]);
const appliedRows = shallowRef<{rows:Entry[];hint?:string}>();
const counts = shallowRef<Counts>();
const selected = shallowRef(new Set<number>());
const operation = shallowRef<Action>();
const manualOpening=shallowRef<ManualOpening>();
const pendingManual = shallowRef(new Map<number,PendingManual>());
const verifyingManual = computed(()=>{
  const op=operation.value;
  return !!op&&op.kind!=="delete"&&pendingManual.value.get(op.row.id)?.opening.op===op;
});
const draft = ref("");
const notice = ref("");
const warning = ref("");
const conflict = ref(false);
const loading = ref(false);
const busy = ref(false);
const failed = ref(false);
const container = ref<HTMLElement>();
const fullRows = ref(false);

const screen = computed(() => rows.value.slice((page.value - 1) * size, page.value * size));
const selectedRows = computed(() => rows.value.filter((row) => selected.value.has(row.id)));
const activeInPage = computed(() => screen.value.filter((row) => selected.value.has(row.id)).length);
const selectedCount = computed(() => selected.value.size);
const totalForFilter = computed(() => counts.value?.[filter.value] ?? 0);
const groupHeads = computed(() => filter.value==="all"
  ? screen.value.map((_,i)=>memoryGroupStart(screen.value,i)) : []);
const prefDescription = computed(() => {
  if (preference.value?.kind==="unsupported")
    return "当前后端不支持自动提取。已有记忆与候选仍可手动管理。";
  if (prefFailure.value==="write") return "未确认保存，仍显示上次读取的偏好，请重新读取。";
  if (prefFailure.value==="read" || preference.value?.kind==="unverified")
    return "未能核对自动生成设置，暂不可修改。";
  if (preference.value?.kind==="agent") return "智能体会将可复用的偏好和项目约定放入候选，确认后用于后续对话。关闭后仍可手动管理记忆。";
  if (preference.value?.kind==="legacy")
    return "旧服务仅返回偏好，未核实自动生成是否运行。关闭偏好不影响已有记忆。";
  return "正在读取自动生成设置。";
});

const editRow = computed(() => (operation.value?.kind === "edit" ? operation.value.row : null));
const editLength = computed(() => textSize(draft.value));
const editChanged = computed(() => (editRow.value ? draft.value.trim() !== editRow.value.text.trim() : false));
const editSource = computed<Level>(() => (editRow.value ? level(editRow.value) : "session"));
const editPromoteTarget = computed<Level>(() => (editSource.value === "session" ? "project" : "global"));

const modalTitle = computed(() => {
  const op = operation.value;
  if (!op) return "";
  if (op.kind === "edit") return "记忆详情";
  if (op.kind === "move") return `转为${labels[op.scope]}记忆？`;
  return `删除 ${op.rows.length} 条记忆？`;
});
const modalConfirmLabel = computed(() => {
  const op = operation.value;
  if (!op) return "";
  if(verifyingManual.value)return "重新核对（只读）";
  return op.kind === "edit" ? "保存" : op.kind === "move" ? "确认变更" : "确认删除";
});
const modalConfirmEnabled = computed(() => {
  const op = operation.value;
  if (!op || busy.value || conflict.value) return false;
  if(verifyingManual.value)return true;
  return op.kind !== "edit" || (editLength.value > 0 && editLength.value <= 500);
});

const lifetime = new AbortController();
let read: AbortController | undefined;
let delay: ReturnType<typeof setTimeout> | undefined;

const request = () => options(filter.value, candidate.value, search.value);

async function loadPrefs() {
  if (lifetime.signal.aborted || busy.value || prefLoading.value) return;
  prefLoading.value = true;
  prefFailure.value = undefined;
  try {
    const value = await props.host.read(lifetime.signal);
    if (!lifetime.signal.aborted) preference.value = value;
  } catch {
    if (!lifetime.signal.aborted) {
      preference.value = undefined;
      prefFailure.value = "read";
    }
  } finally {
    if (!lifetime.signal.aborted) prefLoading.value = false;
  }
}

async function writeEnabled(value: boolean) {
  const current = preference.value;
  if (lifetime.signal.aborted || busy.value || prefLoading.value || prefFailure.value ||
      (current?.kind !== "legacy" && current?.kind !== "agent") || value === current.enabled) return;
  busy.value = true;
  notice.value = "";
  try {
    await props.host.write(value);
    if (!lifetime.signal.aborted) {
      preference.value = {kind:current.kind,enabled:value};
      notice.value = "已保存记忆偏好。";
    }
  } catch {
    if (!lifetime.signal.aborted) prefFailure.value = "write";
    else props.host.notify();
  } finally {
    if (!lifetime.signal.aborted) busy.value = false;
  }
}

function goPage(next: number) {
  page.value = next;
  if (container.value) container.value.scrollTop = 0;
}

function refresh(renew = true, wait = 0) {
  if (lifetime.signal.aborted) return;
  read?.abort();
  if (delay) clearTimeout(delay);
  read = new AbortController();
  const signal = read.signal;
  selected.value = new Set();
  if (renew) counts.value = undefined;
  failed.value = false;
  loading.value = true;
  const target = request();
  async function run() {
    try {
      const [list, total] = await Promise.all([
        props.host.list(target, signal),
        counts.value ?? props.host.totals(target.includeCandidate, signal).catch(() => undefined),
      ]);
      if (signal.aborted) return;
      counts.value = total;
      const next=ordered(list);
      rows.value=next;
      appliedRows.value={rows:next,hint:target.q};
      goPage(1);
    } catch {
      if (!signal.aborted) {
        rows.value = [];
        appliedRows.value=undefined;
        failed.value = true;
      }
    } finally {
      if (!signal.aborted) loading.value = false;
    }
  }
  if (wait) delay = setTimeout(() => void run(), wait);
  else void run();
}

onMounted(() => {
  void loadPrefs();
  refresh();
});

onBeforeUnmount(() => {
  lifetime.abort();
  read?.abort();
  if (delay) clearTimeout(delay);
});

function pendingManualMessage(ticket:PendingManual){
  return ticket.acknowledged
    ? "服务已回执，但正文或归属尚未核对。保留原稿，只可重新读取，不会重发。"
    : "这次操作可能已写入，结果尚未核对。保留原稿，只可重新读取，不会重发。";
}
function reopenManual(id:number){
  const ticket=pendingManual.value.get(id);
  if(!ticket||busy.value||lifetime.signal.aborted)return;
  if(!ticket.opening.current?.()||props.host.manual!==ticket.io){
    notice.value="原设置范围已离开，本次页面不会再次提交该记忆。";
    return;
  }
  operation.value=ticket.opening.op;manualOpening.value=ticket.opening;draft.value=ticket.draft;
  warning.value=pendingManualMessage(ticket);conflict.value=false;
}
function openAction(next: Action) {
  if (busy.value) return;
  if(next.kind!=="delete"){
    if(pendingManual.value.has(next.row.id)){reopenManual(next.row.id);return;}
    const before=manualOpening.value, previous=operation.value, shown=appliedRows.value;
    const continuing=before?.op.row===next.row&&
      (previous===before.op||previous?.kind==="delete"&&previous.back===next.row);
    manualOpening.value={op:next,current:continuing?before?.current:props.host.manualScope?.(),
      hint:continuing?before?.hint:shown?.rows===rows.value&&shown.rows.includes(next.row)?shown.hint:undefined};
  }
  operation.value = next;
  warning.value = "";
  conflict.value = false;
  if (next.kind === "edit") draft.value = next.row.text;
}

function closeAction() {
  if (busy.value) return;
  const op = operation.value;
  if(verifyingManual.value){
    operation.value=undefined;manualOpening.value=undefined;warning.value="";draft.value="";
    return;
  }
  const original = op?.kind === "move" ? op.row : op?.kind === "delete" ? op.back : undefined;
  if (original && !conflict.value) {
    openAction({ kind: "edit", row: original });
  } else {
    operation.value = undefined;
    manualOpening.value=undefined;
    draft.value = "";
    if (conflict.value) refresh();
  }
}

function ownsManual(opening:ManualOpening,io:ManualMemoryPort){
  return !lifetime.signal.aborted&&operation.value===opening.op&&manualOpening.value===opening&&
    props.host.manual===io&&opening.current?.()===true;
}
async function checkManual(ticket:PendingManual){
  const {opening,plan,io}=ticket, op=opening.op;
  const current=()=>pendingManual.value.get(op.row.id)===ticket&&ownsManual(opening,io);
  if(!current()){
    if(!lifetime.signal.aborted&&operation.value===op)warning.value="已离开原设置范围，未在新范围重新读取或提交。";
    return;
  }
  let verified=false;
  try{
    verified=await verifyManualMemory(plan,io,lifetime.signal,current);
  }catch{/* absence or a failed readback cannot establish the result */}
  if(!current()){
    if(!lifetime.signal.aborted&&operation.value===op)warning.value="已离开原设置范围，迟到回执未采用。";
    return;
  }
  if(!verified){warning.value=pendingManualMessage(ticket)+" 目标可能不在本次最多 500 条的结果内。";return;}
  notice.value=ticket.acknowledged
    ? op.kind==="edit"?"已保存并核对记忆。":`已核对：记忆已转为${labels[op.scope]}范围。`
    : "已核对当前记忆状态符合请求；提交回执未确认。";
  const rest=new Map(pendingManual.value);rest.delete(op.row.id);pendingManual.value=rest;
  operation.value=undefined;manualOpening.value=undefined;draft.value="";
  refresh();
}
async function applyManual(op:ManualAction){
  const io=props.host.manual, ledger=props.host.manualLedger, opening=manualOpening.value;
  const ticket=pendingManual.value.get(op.row.id);
  if(ticket){
    if(ticket.opening.op===op&&ticket.io===io)await checkManual(ticket);
    return;
  }
  if(!io||!ledger||!opening||opening.op!==op||!ownsManual(opening,io)){
    warning.value="原设置范围或操作入口已失效，未提交。请关闭后重新选择。";
    return;
  }
  if(pendingManual.value.size>=pendingManualLimit||ledger.full()||ledger.has(op.row.id)){
    warning.value="该记忆仍在提交，或本页待核对记录已到上限。未提交；请先核对已有记录。";
    return;
  }
  const current=()=>ownsManual(opening,io)&&props.host.manualLedger===ledger;
  const supplied=draft.value;
  const intent=makeManualMemoryIntent(op.row,op.kind==="edit"?{kind:"edit",text:supplied}:{kind:"move",scope:op.scope},opening.hint);
  if(!intent){
    warning.value=op.kind==="move"?"无法确认此记忆的原归属或目标，未提交。":"无法确认原记忆或正文，未提交。";
    return;
  }
  let plan:ManualMemoryPlan|undefined;
  try{
    plan=await prepareManualMemory(intent,io,lifetime.signal,current);
  }catch{
    if(!lifetime.signal.aborted&&operation.value===op)warning.value=current()
      ?"无法读取原记忆或来源会话，未提交。":"已离开原设置范围，未提交。";
    return;
  }
  if(!current()){
    if(!lifetime.signal.aborted&&operation.value===op)warning.value="已离开原设置范围，未提交。";
    return;
  }
  if(!plan){
    conflict.value=true;
    warning.value=op.kind==="move"&&op.scope==="project"
      ?"无法核对原记忆及来源会话的项目，未提交。"
      :"原记忆、来源或归属未核对，未提交。关闭后可重新读取。";
    return;
  }
  const token=ledger.reserve(plan.before.id);
  if(!token){warning.value="该记忆仍在提交，未发起第二次请求。";return;}
  let acknowledged=false;
  try{
    acknowledged=memoryManualAck(await io.write(plan,()=>ledger.owns(token)&&current()));
  }catch(error){
    if(error instanceof ManualMemoryNotSent){
      if(!lifetime.signal.aborted&&operation.value===op)warning.value="原操作已失效，未提交。";
      return;
    }
  }finally{
    // A closed view cannot leave this ID locked indefinitely in the whole shell.
    ledger.release(token);
  }
  if(lifetime.signal.aborted){props.host.notify();return;}
  const pending:PendingManual={opening,io,plan,acknowledged,draft:supplied};
  pendingManual.value=new Map(pendingManual.value).set(op.row.id,pending);
  await checkManual(pending);
}
async function applyAction() {
  const op = operation.value;
  if (!op || busy.value || conflict.value) return;
  if (op.kind === "edit" && !verifyingManual.value && (!textSize(draft.value) || textSize(draft.value) > 500)) return;
  busy.value = true;
  warning.value = "";
  notice.value = "";
  try {
    if(op.kind!=="delete"){await applyManual(op);return;}
    const latest = await props.host.list(request(), lifetime.signal);
    if (lifetime.signal.aborted) return;
    const plan = op.rows;
    if (!confirmRows(plan, latest)) {
      conflict.value = true;
      warning.value = "记录已更新或不在本次查询范围，未提交。请保留需要的文本，关闭后重新核对。";
      return;
    }
    const removed = await removeChecked(plan, props.host.remove);
    notice.value = `已删除 ${removed} 条。${removed < plan.length ? `操作已停止，余下 ${plan.length - removed} 条未确认。` : ""}`;
    if (removed < plan.length && lifetime.signal.aborted) props.host.notify();
    operation.value = undefined;
    draft.value = "";
    refresh();
  } catch {
    warning.value = "操作未确认，请刷新后核对。";
    if (lifetime.signal.aborted) props.host.notify();
  } finally {
    busy.value = false;
  }
}

function selectIds(ids: number[], on: boolean) {
  const current = new Set(selected.value);
  for (const id of ids) {
    if (on) current.add(id);
    else current.delete(id);
  }
  selected.value = current;
}

function toggleRows() {
  const rail = container.value;
  if (!rail || busy.value) return;
  // 最多 30 行。只在使用者切换密度时记录首个可见条目，不监听列表滚动。
  const edge = rail.getBoundingClientRect().top;
  const first = Array.from(rail.querySelectorAll<HTMLElement>(".mr-row")).find((el) => el.getBoundingClientRect().bottom > edge + 1);
  const before = first ? first.getBoundingClientRect().top - edge : 0;
  fullRows.value = !fullRows.value;
  void nextTick(() => {
    if (!first || container.value !== rail || !first.isConnected) return;
    const fresh = first.getBoundingClientRect();
    const hold = Math.max(before, 1 - fresh.height);
    rail.scrollTop += fresh.top - rail.getBoundingClientRect().top - hold;
  });
}

function clearSelection() {
  if (busy.value) return;
  selected.value = new Set();
  void nextTick(() => container.value?.closest(".wb-memory")?.querySelector<HTMLElement>(".mr-expand")?.focus({ preventScroll: true }));
}

function selectFilter(key: Filter) {
  if (filter.value === key) return;
  filter.value = key;
  notice.value = "";
  refresh(false);
}

function onSearchUpdate(v: string) {
  search.value = v;
  notice.value = "";
  refresh(false, 300);
}

function toggleCandidate(v: boolean) {
  candidate.value = v;
  notice.value = "";
  refresh();
}

function metadata(item: Entry) {
  return [
    labels[level(item)],
    kindNames.get(item.kind) ?? item.kind,
    props.host.time(item.generated_at),
    `使用 ${item.usage_count} 次`,
    item.expires_at ? `${props.host.time(item.expires_at)} 过期` : "",
  ].filter(Boolean).join(" · ");
}
</script>

<template>
  <div class="wb-memory">
    <div class="ui-card">
      <div class="ui-card-row">
        <div class="ui-card-row-info">
          <div class="ui-card-row-title">AI 主动生成记忆</div>
          <div class="ui-card-row-desc" :role="prefFailure?'alert':undefined">{{ prefDescription }}</div>
        </div>
        <div class="ui-card-row-control"><NSwitch
          v-if="(preference?.kind === 'legacy' || preference?.kind === 'agent') && !prefFailure && !prefLoading"
          aria-label="AI 主动生成记忆"
          :value="preference.enabled"
          :disabled="busy"
          @update:value="(v: boolean) => void writeEnabled(v)"
        />
        <div v-else class="mr-pref-state">
          <span v-if="preference?.enabled !== undefined">
            {{ prefFailure === 'write' ? '上次读取偏好' : '已保存偏好' }}：{{ preference.enabled ? "开启" : "关闭" }}
          </span>
          <span v-else-if="!prefLoading">偏好未核对</span>
          <NButton v-if="prefFailure || preference?.kind === 'unverified'" size="small"
            :disabled="busy || prefLoading" @click="void loadPrefs()">重新读取</NButton>
        </div>
        </div>
      </div>

      <div class="ui-card-row">
        <div class="ui-card-row-info">
          <div class="ui-card-row-title">显示候选记忆</div>
          <div class="ui-card-row-desc">低置信记忆不注入提示词，但可被检索，编辑或提升后转为正式记忆</div>
        </div>
        <div class="ui-card-row-control"><NSwitch
          aria-label="显示候选记忆"
          :value="candidate"
          :disabled="busy"
          @update:value="toggleCandidate"
        />
        </div>
      </div>
    </div>

    <div class="mr-tools">
      <GeneralChoice label="记忆作用域" :values="filterKeys.map(key=>[key,labels[key]] as const)"
        :counts="counts??undefined" :disabled="busy" :current="filter" @change="selectFilter"/>
      <div class="mr-find">
        <NInput
          :value="search"
          clearable
          :input-props="{ 'aria-label': '搜索记忆' }"
          :disabled="busy"
          size="small"
          placeholder="搜索所有记忆内容"
          @update:value="onSearchUpdate"
        />
        <Teleport defer to="#native-page-actions">
          <NButton size="small" :disabled="busy || loading" @click="notice = ''; refresh()"><SettingIcon name="reload"/>刷新</NButton>
        </Teleport>
      </div>
    </div>

    <p v-if="notice" role="status">{{ notice }}</p>
    <div v-if="pendingManual.size&&!operation" class="mr-actions">
      <p role="status">本页有 {{pendingManual.size}} 条待核对。离开此页不再保留原稿或核对票，也不会自动重发。</p>
      <template v-for="([id,pending]) in pendingManual" :key="id">
        <NButton v-if="pending.opening.current?.()" size="small" :disabled="busy" @click="reopenManual(id)">
          核对记忆 #{{id}}
        </NButton>
      </template>
    </div>

    <div v-if="!loading && !failed && rows.length > 0" class="ui-card mr-list-card">
    <div class="mr-selection">
      <NCheckbox
        :checked="activeInPage === screen.length && activeInPage > 0"
        :indeterminate="Boolean(activeInPage) && activeInPage < screen.length"
        :disabled="busy"
        @update:checked="(value: boolean) => selectIds(screen.map((item) => item.id), value)"
      >
        选择本页
      </NCheckbox>
      <small>{{ selectedCount ? `已选 ${selectedCount} 条` : `已载入 ${rows.length} 条` }}</small>
      <NButton
        v-if="rows.length > size"
        size="small"
        quaternary
        :disabled="busy"
        @click="selectIds(rows.map((item) => item.id), selectedCount !== rows.length)"
      >
        {{ selectedCount === rows.length ? "取消全选" : "全选已载入" }}
      </NButton>
      <NButton
        v-if="selectedCount > 0 && selectedCount < rows.length"
        size="small"
        quaternary
        :disabled="busy"
        @click="clearSelection"
      >
        清空选择
      </NButton>
      <NButton
        size="small"
        quaternary
        :aria-pressed="fullRows"
        :disabled="busy"
        class="mr-expand"
        @click="toggleRows"
      >
        {{ fullRows ? "收起正文" : "展开正文" }}
      </NButton>
      <NButton
        v-if="selectedCount > 0"
        size="small"
        type="error"
        :disabled="busy"
        @click="openAction({ kind: 'delete', rows: selectedRows })"
      >
        删除所选
      </NButton>
    </div>

    <p v-if="loading" role="status">正在读取记忆…</p>
    <p v-else-if="failed" role="alert">未能读取记忆，请刷新重试。</p>
    <PrintGuide
      v-else-if="!rows.length && search"
      kind="search"
      label="未找到匹配的记忆，试试其他关键词。"
      detail="可以清空搜索或切换范围。"
    />
    <PrintGuide
      v-else-if="!rows.length"
      kind="memory"
      label="暂无记忆"
      detail="有记录以后，可以按范围筛选，再查看和编辑。"
    />
    <template v-else>
      <p v-if="!search.trim() && totalForFilter > rows.length" class="mr-limit-note">
        仅展示最常用的 {{ rows.length }} 条，可通过搜索查找其余记忆。
      </p>
      <div ref="container" class="mr-scroll" :data-full="fullRows">
        <template v-for="(row,i) in screen" :key="row.id">
          <h4 v-if="groupHeads[i]" class="mr-scope-heading">{{ labels[level(row)] }}记忆</h4>
        <div
          class="mr-row"
          :class="{ 'mr-selected': selected.has(row.id) }"
        >
          <NCheckbox
            :checked="selected.has(row.id)"
            :aria-label="`选择记忆 ${row.id}`"
            :disabled="busy"
            @update:checked="(v: boolean) => selectIds([row.id], v)"
          />
          <button
            type="button"
            class="mr-text"
            :disabled="busy"
            @click="openAction({ kind: 'edit', row })"
          >
            <span>
              <NTag v-if="row.candidate" size="tiny" type="warning" :bordered="false">候选</NTag>
              {{ row.text }}
            </span>
            <small>{{ metadata(row) }}</small>
          </button>
          <NButton
            size="small"
            type="error"
            quaternary
            :disabled="busy"
            @click="openAction({ kind: 'delete', rows: [row] })"
          ><SettingIcon name="delete"/>删除</NButton>
        </div>
        </template>
      </div>
      <div v-if="rows.length > size" class="mr-pager">
        <NPagination
          :page="page"
          :page-size="size"
          :item-count="rows.length"
          :page-slot="5"
          size="small"
          @update:page="goPage"
        />
      </div>
    </template>
    </div>

    <NModal
      v-if="operation"
      :show="true"
      preset="card"
      :title="modalTitle"
      class="wb-memory-modal"
      :closable="!busy"
      :mask-closable="!busy"
      :close-on-esc="!busy"
      @update:show="(v: boolean) => { if (!v) closeAction(); }"
    >
      <div class="mr-body">
        <template v-if="operation.kind === 'edit' && editRow">
          <p>{{ metadata(editRow) }}</p>
          <p v-if="editRow.candidate">保存或更改作用域将确认这条候选记忆。</p>
          <NInput
            type="textarea"
            :rows="6"
            :value="draft"
            :input-props="{ 'aria-label': '记忆内容' }"
            :disabled="busy"
            :readonly="verifyingManual"
            @update:value="(value: string) => { if(!verifyingManual)draft = value; }"
          />
          <p :role="editLength > 500 ? 'alert' : 'status'">
            {{ editLength }} / 500{{ editLength > 500 ? "，请缩短后保存。" : "" }}
          </p>
          <p v-if="editChanged">修改正文后先保存，再调整作用域或删除。</p>
          <div v-else-if="!verifyingManual" class="mr-actions">
            <NButton
              v-if="editSource !== 'global'"
              size="small"
              :disabled="busy || conflict"
              @click="openAction({ kind: 'move', scope: editPromoteTarget, row: editRow })"
            >
              提升为{{ labels[editPromoteTarget] }}记忆
            </NButton>
            <NButton
              v-if="editSource !== 'session'"
              size="small"
              :disabled="busy || conflict"
              @click="openAction({ kind: 'move', scope: 'session', row: editRow })"
            >
              降级为会话记忆
            </NButton>
            <NButton
              size="small"
              type="error"
              quaternary
              :disabled="busy || conflict"
              @click="openAction({ kind: 'delete', rows: [editRow], back: editRow })"
            ><SettingIcon name="delete"/>删除</NButton>
          </div>
        </template>

        <template v-else-if="operation.kind === 'move'">
          <p>{{ prompt[operation.scope] }}</p>
          <div>{{ operation.row.text }}</div>
        </template>

        <template v-else-if="operation.kind === 'delete'">
          <p>将永久删除以下记录，无法恢复。</p>
          <ol>
            <li v-for="row in operation.rows" :key="row.id">{{ labels[level(row)] }} · {{ row.text }}</li>
          </ol>
        </template>

        <p v-if="warning" role="alert">{{ warning }}</p>
      </div>

      <template #footer>
        <div class="mr-actions">
          <NButton size="small" :disabled="busy" @click="closeAction">{{verifyingManual?"暂时关闭":"取消"}}</NButton>
          <NButton
            size="small"
            :type="operation.kind === 'delete' ? 'error' : 'primary'"
            :disabled="!modalConfirmEnabled"
            @click="void applyAction()"
          >
            {{ modalConfirmLabel }}
          </NButton>
        </div>
      </template>
    </NModal>
  </div>
</template>

<style scoped>
.mr-pref-state {display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:4px;min-width:0;font-size:.9em}
.mr-scope-heading {margin:0;padding:8px;color:var(--text-2);font-size:.9em}
</style>
