<script setup lang="ts">
import DadaEmpty from "../../design/DadaEmpty.vue";
/** S10 工作流模板清单：保留只读预设与用户模板权限边界，总量大时按页挂载。 */
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import { NButton, NInput, NModal, NPagination, NSwitch, NTag } from "naive-ui";
import { steps, type FlowHost, type Template } from "../../core/flowSettings";
import { readableError } from "../../core/errorMessage";

defineOptions({ name: "TemplateList" });
const props = defineProps<{ host: FlowHost }>();

const FlowPlanEditor = defineAsyncComponent(() => import("./FlowPlanEditor.vue"));

const catalog = shallowRef<Template[]>([]);
const removeTarget = shallowRef<Template>();
const listRoot=ref<HTMLElement>();
let originalButton:HTMLButtonElement|undefined, cancelledKey:string|undefined;
function openRemove(item:Template,e:MouseEvent){
  if(item.source!=="user"||notReady.value)return;
  cancelledKey=undefined;originalButton=e.currentTarget instanceof HTMLButtonElement?e.currentTarget:undefined;
  removeTarget.value=item;
}
function cancelRemove(){
  if(removeTarget.value)cancelledKey=removeTarget.value.key;
  removeTarget.value=undefined;
}
function returnRemoveFocus(){
  const key=cancelledKey;cancelledKey=undefined;
  if(!key||lifetime.signal.aborted||removeTarget.value)return;
  // 列表被重画时，只按原模板身份找回按钮，不焦点到相邻模板。
  const row=Array.from(listRoot.value?.querySelectorAll<HTMLElement>("li[data-template]")??[]).find(x=>x.dataset.template===key);
  const target=originalButton?.isConnected&&row?.contains(originalButton)?originalButton:row?.querySelector<HTMLButtonElement>("button[data-remove-template]");
  if(target&&!target.disabled)target.focus({preventScroll:true});originalButton=undefined;
}
type Opening={item:Template;current:()=>boolean;close:(refresh:boolean,verified?:boolean)=>void};
const editing = shallowRef<Opening>();
const verifiedMessage = ref("");
const busy = ref(false);
const failed = ref(false);
const message = ref("");
const page = ref(1);
const query = ref("");
const lifetime = new AbortController();
const limit = 20;

const groups = computed(() => {
  const needle = query.value.trim().toLocaleLowerCase();
  return catalog.value.filter((row) => !needle || `${row.name} ${row.description || ""}`.toLocaleLowerCase().includes(needle));
});
const pagedGroups = computed(() => groups.value.slice((page.value - 1) * limit, page.value * limit));
const notReady = computed(() => busy.value || failed.value || Boolean(removeTarget.value || editing.value));

async function load() {
  failed.value = false;
  try {
    const rows = await props.host.templates(lifetime.signal);
    if (lifetime.signal.aborted) return;
    catalog.value = rows;
    page.value = Math.max(1, Math.min(page.value, Math.ceil(groups.value.length / limit)));
  } catch (e) {
    if (lifetime.signal.aborted) return;
    failed.value = true;
    message.value = readableError(e, "无法读取模板。请刷新后核对列表。");
  }
}

async function perform(update?: () => Promise<unknown>) {
  if (busy.value || lifetime.signal.aborted) return;
  busy.value = true;
  message.value = "";
  try {
    await update?.();
    if (!lifetime.signal.aborted) await load();
  } catch (e) {
    failed.value = true;
    message.value = readableError(e, "操作结果未确认，请刷新后再试。");
  } finally {
    busy.value = false;
  }
}

onMounted(() => void perform());
onBeforeUnmount(() => lifetime.abort());

function createTemplate() {
  const n = catalog.value.filter((t) => t.source === "user").length + 1;
  let created: Template | undefined;
  if (notReady.value) return;
  void perform(async () => {
    created = await props.host.create(`我的模板 ${n}`);
  }).then(() => {
    if (!lifetime.signal.aborted && created && created.source === "user" && !failed.value) {
      openEditor(created);
    }
  });
}

function confirmRemove() {
  const target = removeTarget.value;
  if (!target || target.source !== "user" || busy.value) return false;
  cancelledKey=undefined;originalButton=undefined;
  removeTarget.value = undefined;
  void perform(async () => {
    if (!(await props.host.remove(target.key)).ok) throw Error();
  });
}

function openEditor(item:Template) {
  if (notReady.value || lifetime.signal.aborted || item.source !== "user" ||
      typeof item.key !== "string" || !item.key || item.key === "." || item.key === "..") return;
  verifiedMessage.value = "";
  const opening:Opening = {
    item,
    current:()=>!lifetime.signal.aborted && editing.value === opening,
    close(shouldRefresh,verified) {
      if (!opening.current()) return;
      editing.value = undefined;
      if (verified) verifiedMessage.value = "核对时，已保存的模板内容与这份草稿一致。";
      if (shouldRefresh) void perform();
    },
  };
  editing.value = opening;
}
</script>

<template>
  <section ref="listRoot" aria-label="模板" class="wb-flow-templates">
    <header>
      <h3>模板</h3>
      <NButton size="small" :disabled="notReady" @click="createTemplate">新建模板</NButton>
    </header>
    <p>内置预设只读。复制后再调整，或在工作流结束时将计划保存为模板。</p>

    <NInput
      v-if="catalog.length > limit || query"
      :value="query"
      placeholder="按名称或说明查找模板"
      clearable
      :input-props="{ 'aria-label': '查找模板' }"
      @update:value="(v: string) => { query = v; page = 1; }"
    />

    <p v-if="verifiedMessage" role="status">{{ verifiedMessage }}</p>
    <div v-if="message" role="alert">
      {{ message }}
      <NButton size="small" :disabled="busy" @click="void perform()">刷新模板</NButton>
    </div>

    <p v-if="busy && !groups.length && !message" role="status">正在读取模板…</p>
    <DadaEmpty v-else-if="!groups.length && !message" :heading="query?'没有匹配的模板':'暂时没有模板。'"/>
    <ul>
      <li v-for="row in pagedGroups" :key="row.key" :data-template="row.key">
        <div>
          <strong>{{ row.name }}</strong>
          <p>{{ row.description || "无说明" }}</p>
          <small>
            {{ row.source === "user" ? "我的模板" : "内置预设" }} · {{ steps(row.plan) }} 个步骤
            <NTag v-if="!row.enabled" size="small" :bordered="false">已停用</NTag>
          </small>
        </div>
        <div v-if="row.source === 'user'">
          <NButton size="small" :disabled="notReady" @click="openEditor(row)">编辑</NButton>
          <NSwitch
            size="small"
            :value="row.enabled"
            :aria-label="`启用模板 ${row.name}`"
            :disabled="notReady"
            @update:value="(v: boolean) => void perform(() => host.enable(row.key, v))"
          />
          <NButton size="small" type="error" quaternary :disabled="notReady" data-remove-template @click="openRemove(row,$event)">
            删除
          </NButton>
        </div>
        <div v-else>
          <NButton size="small" :disabled="notReady" @click="void perform(() => host.copy(row.key))">
            复制为我的模板
          </NButton>
        </div>
      </li>
    </ul>

    <NPagination
      v-if="groups.length > limit"
      :page="page"
      :page-size="limit"
      :item-count="groups.length"
      :page-slot="5"
      @update:page="(v: number) => { page = v; }"
    />

    <FlowPlanEditor
      v-if="editing"
      :item="editing.item"
      :host="host.draft"
      :current="editing.current"
      :close="editing.close"
    />

    <NModal
      :show="Boolean(removeTarget)"
      preset="dialog"
      title="删除模板"
      class="settings-flow-template-delete" type="error" :show-icon="false"
      :positive-button-props="{type:'error'}"
      :content="`删除模板「${removeTarget?.name || ''}」？已按它规划的工作流不受影响。`"
      positive-text="删除"
      negative-text="取消"
      @positive-click="confirmRemove"
      @after-leave="returnRemoveFocus" @update:show="(v:boolean)=>{if(!v)cancelRemove();}"
    />
  </section>
</template>

<style data-flow-template-theme>
/* 已存对象的不可逆删除单独按旧危险实色；与草稿侧的浅色次按钮区分。 */
.settings-flow-template-delete button.n-button--error-type {--n-color:var(--error,#bb6673)!important;--n-color-hover:var(--error,#bb6673)!important;--n-text-color:var(--color-destructive-foreground,#351b20)!important;--n-text-color-hover:var(--color-destructive-foreground,#351b20)!important;}
:root[data-theme="dark"] .settings-flow-template-delete button.n-button--error-type {--n-color:#ed9997!important;--n-color-hover:#e8a4a2!important;--n-text-color:#351b20!important;--n-text-color-hover:#351b20!important;}
</style>
