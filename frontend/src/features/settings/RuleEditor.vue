<script setup lang="ts">
import SettingIcon from "../../design/atoms/SettingIcon.vue";
import GeneralRow from "./GeneralRow.vue";
import {iconGlyph} from "../../design/glyph";
const FileIcon=()=>iconGlyph("fileText",16,"file-text");
import DadaEmpty from "../../design/DadaEmpty.vue";
import {computed,ref,shallowRef,onMounted,onBeforeUnmount,watch} from "vue";
import {NButton,NInput,NSwitch} from "naive-ui";
import {SettingChoice} from "../../design-support/namedSelect";
import {bySource,draftBuffer,ruleProject,hostProjectIntent,projectMembership,RuleNotSent,type Field,type FileMatch,type Project,type ProjectIntent,type RuleHost,type Source} from "../../core/rules";
import {checkedRuleConfig} from "./ruleReceipt";
import "../../plugins/rules.css";
import "../../design-support/rule-desk.css";

const input=defineProps<{host:RuleHost;projects:Project[];currentId?:number|null}>();
const header=shallowRef<HTMLElement|null>(null);
onMounted(()=>{header.value=desk.value?.closest(".ui-page-inner")?.querySelector<HTMLElement>("#native-page-actions")??null;});
const project = shallowRef<Project>();
const desk = ref<HTMLElement>();
const sources = shallowRef<Source[]>([]);
const files = shallowRef<FileMatch[]>([]);
const words = { global_rules: ref(""), workdir_rules: ref("") };
const loadFailure = ref(false), scanFailure = ref(false), writeFailure = ref(false), writeNotSent = ref(false);
const toggleFailure = ref<"unknown"|"unknown-other"|"not-sent"|"">("");
const loading = ref(false), scanning = ref(false), changing = ref(false), toggling = ref(false);
const status = ref(""), transitionFailure = ref(""), discardPrompt = ref(false);
const pending = shallowRef<ProjectIntent & { eligible:()=>boolean }>();
const roster = projectMembership();
const displayed = shallowRef<()=>boolean>(()=>true);
const ownerActive = (owner?: Project) => !owner ||
  !!ruleProject(input.projects, owner) && input.host.hasProject(owner);
const capture = (owner?: Project) => {
  const member = roster.capture(owner);
  return () => ownerActive(owner) && member();
};
const allowCurrentDraft = computed(() => ownerActive(project.value) && displayed.value());
const save:RuleHost["save"] = async (patch, allowed) =>
  checkedRuleConfig(await input.host.save(patch,allowed),patch.project_path,patch);
const drafts=draftBuffer(save);
const options = computed(() => input.projects.map(p => ({label: p.name || p.path, value: p.id})));
const grouped = computed(() => bySource(sources.value, files.value));
let request = 0, sequence = 0, scanId = 0, alive = true;
let timer: ReturnType<typeof setTimeout> | undefined;

async function flush(retry = false) {
  clearTimeout(timer);
  if (!drafts.dirty) return true;
  const order = ++sequence;
  status.value = "保存中…";
  const ok = await drafts.flush(retry);
  if (!alive || order !== sequence) return ok;
  writeFailure.value = !ok;
  writeNotSent.value = !ok && drafts.notSent;
  status.value = ok ? "已保存" : "";
  return ok;
}
function edit(key: Field, value: string) {
  if (locked.value || (key === "workdir_rules" && !project.value)) return;
  const owner = project.value && {...project.value}; // freeze exact id + path at edit time
  words[key].value = value;
  drafts.edit(key, value, owner?.path, capture(owner));
  ++sequence;
  status.value = "等待保存";
  clearTimeout(timer);
  timer = setTimeout(() => void flush(), 300);
}
async function scan() {
  const owner = project.value;
  if (!owner || locked.value || !alive) return;
  const id = ++scanId, epoch = request;
  const current = () => alive && id === scanId && epoch === request && ownerActive(owner);
  scanning.value = true;
  scanFailure.value = false;
  try {
    const list = await input.host.scan(owner.path);
    if (current()) files.value = list;
  } catch {
    if (current()) scanFailure.value = true;
  } finally { if (current()) scanning.value = false; }
}
async function readProject(next?: Project) {
  const id = request, member = capture(next);
  const current = () => alive && id === request && member();
  project.value = next;
  displayed.value = member;
  status.value = "";
  words.global_rules.value = words.workdir_rules.value = "";
  sources.value = [];
  files.value = [];
  loadFailure.value = scanFailure.value = false;
  loading.value = true;
  try {
    const data = checkedRuleConfig(await input.host.read(next?.path),next?.path);
    if (!current()) return;
    words.global_rules.value = data.global_rules || "";
    words.workdir_rules.value = next ? data.workdir_rules || "" : "";
    sources.value = data.sources;
  } catch {
    if (current()) loadFailure.value = true;
  } finally {
    if (current()) {
      loading.value = false;
      if (!loadFailure.value) void scan();
    }
  }
}
function choose(intent: ProjectIntent) {
  // Invalidate old replies and block old editing synchronously, even during another write.
  const target = intent.target && {...intent.target};
  pending.value = {...intent,target,eligible:capture(target)};
  ++request; ++scanId;
  scanning.value = loading.value = false;
  transitionFailure.value = "";
  queueMicrotask(() => void advance());
}
async function advance() {
  if (!alive || !pending.value || changing.value || toggling.value || writeFailure.value ||
      transitionFailure.value) return;
  changing.value = true;
  try {
    if (!await flush() || !alive) return;
    await input.host.idle();
  } catch {
    if (alive) transitionFailure.value = "暂不能确认上一次写入已结束。";
    return;
  } finally { changing.value = false; }
  if (!alive) return;
  const intent = pending.value;
  if (!intent || intent.waitFor !== undefined) return;
  const next = intent.target && ruleProject(input.projects,intent.target);
  if (intent.target && (!next || !intent.eligible())) {
    transitionFailure.value = "所选项目已不在当前项目列表，请重新选择。";
    return;
  }
  pending.value = undefined;
  void readProject(next);
}
async function retryWrite() {
  if (!allowCurrentDraft.value || changing.value || toggling.value || status.value === "保存中…") return;
  if (await flush(true)) void advance();
}
function discardRevokedDraft() {
  if (!discardPrompt.value || allowCurrentDraft.value || !writeFailure.value || !drafts.discardUnconfirmed()) return;
  discardPrompt.value = writeFailure.value = writeNotSent.value = false;
  status.value = "";
  void advance();
}
function retryRead() {
  if (pending.value) {
    transitionFailure.value = "";
    void advance();
  } else choose({target:project.value});
}
async function toggle(id: string, value: boolean) {
  if (toggling.value || locked.value) return;
  const owner = project.value && {...project.value}, epoch = request;
  const member = capture(owner);
  const current = () => alive && epoch === request && member();
  toggling.value = true;
  toggleFailure.value = "";
  const previous = sources.value;
  const rows = previous.map(row => row.source === id ? { ...row, enabled: value } : row);
  sources.value = rows;
  try {
    const cfg = await save({
      enabled_sources: rows.filter(row => row.enabled).map(row => row.source),
      project_path: owner?.path,
    }, current);
    if (!cfg.sources.some(row=>row.source===id && row.enabled===value)) throw Error("来源回执未确认");
    if (current()) sources.value = cfg.sources;
  } catch (error) {
    if (alive) {
      const same = current();
      if (same) sources.value = previous;
      toggleFailure.value = error instanceof RuleNotSent ? "not-sent" : same ? "unknown" : "unknown-other";
    } else if (!(error instanceof RuleNotSent)) input.host.reportUnsaved();
  } finally {
    if (alive) { toggling.value = false; void advance(); }
  }
}
watch(() => [input.projects, input.currentId] as const, ([list, selected], old) => {
  roster.accept(list);
  if (!old || selected !== old[1]) {
    choose(hostProjectIntent(list,selected));
    return;
  }
  if (pending.value) {
    if (!pending.value.target && pending.value.waitFor === undefined && selected == null && list.length) {
      choose(hostProjectIntent(list,selected));
      return;
    }
    if (pending.value.waitFor !== undefined && pending.value.waitFor === selected) {
      const next = hostProjectIntent(list,selected);
      if (next.target) choose(next);
    }
    return;
  }
  const retained = ruleProject(list,project.value);
  if (retained && displayed.value()) project.value = retained;
  else if (project.value || list.length) choose(hostProjectIntent(list,selected));
}, { immediate: true, flush: "sync" });
onBeforeUnmount(() => {
  alive = false;
  clearTimeout(timer);
  if (drafts.dirty) void drafts.flush().then(ok => { if (!ok) input.host.reportUnsaved(); });
});


const areas=[
  ["global_rules","全局规则","例如：回复使用简体中文；提交前运行类型检查…"],
  ["workdir_rules","项目规则","当前项目的约定，例如目录结构、命名规范…"],
] as const;
const found=computed(()=>grouped.value.filter(s=>s.files.length).length);
const locked=computed(()=>loading.value||changing.value||loadFailure.value||!!pending.value||!allowCurrentDraft.value);
const readStatus=computed(()=>{
  if(status.value==="保存中…")return status.value;
  if(pending.value){
    if(writeFailure.value)return "原项目草稿待处理，尚未切换。";
    if(pending.value.waitFor!==undefined)return "等待项目列表确认…";
    const next=pending.value.target;
    return next?"等待切换到「"+(next.name||next.path)+"」…":"正在切换读取范围…";
  }
  return loading.value?"读取中…":status.value;
});
const select=(id:unknown)=>{const item=input.projects.find(p=>p.id===id);if(item)choose({target:item});};
</script>

<template>
  <div ref="desk" class="ui-page-cards" data-native-settings="rules">
    <section class="ui-section">
      <div class="ui-section-head"><h2 class="ui-section-title">项目</h2></div>
      <div class="ui-card">
      <GeneralRow label="规则归属项目"><template #detail><span class="sb-mono">{{project?.path||"未选择项目"}}</span></template>
      <SettingChoice class="rules-project-select" :config="{
        value:project?.id??null,options,placeholder:'暂无项目','aria-label':'规则归属项目',filterable:true,
        disabled:!options.length||changing||toggling,onUpdateValue:select
      }"/></GeneralRow></div>
      <p v-if="loading||pending||status==='保存中…'" role="status">{{readStatus}}</p>
      <div v-if="loadFailure&&!pending"><p role="alert">读取规则失败，不会覆盖已有内容。</p>
        <NButton size="small" secondary @click="retryRead">重试读取</NButton></div>
      <div v-if="transitionFailure"><p role="alert">{{transitionFailure}}</p>
        <NButton size="small" secondary @click="retryRead">重试读取</NButton></div>
      <div v-if="writeFailure"><p role="alert">{{!allowCurrentDraft?'原项目已不在活动目录，草稿已保留，不能重试或移到其他项目。':writeNotSent?'规则未提交，草稿已保留。':'有规则未确认保存，草稿已保留。'}}</p>
        <NButton v-if="allowCurrentDraft" size="small" secondary :disabled="changing||toggling||status==='保存中…'" @click="retryWrite">重试保存</NButton>
        <template v-else-if="discardPrompt">
          <p>只放弃本页未确认的草稿，不撤回已发出的请求，也不会重新提交。</p>
          <NButton size="small" secondary @click="discardPrompt=false">保留草稿</NButton>
          <NButton size="small" type="error" secondary @click="discardRevokedDraft">确认放弃本页草稿</NButton>
        </template>
        <NButton v-else size="small" secondary @click="discardPrompt=true">放弃本页草稿并继续</NButton>
      </div>
    </section>
    <section class="ui-section">
      <header class="ui-section-head"><div class="ui-section-head-text"><h2 class="ui-section-title">规则来源 · 项目里发现 {{found}} 个</h2>
        <div class="ui-section-desc">关闭后，该来源的规则文档（含子目录中的同名文件）不再注入 Agent 上下文，立即生效</div></div>
        <Teleport :to="header||'body'" :disabled="!header">
          <NButton size="small" secondary :disabled="!project||scanning||locked" @click="scan"><SettingIcon name="reload"/>{{scanning?'扫描中…':'重新扫描'}}</NButton>
        </Teleport>
      </header>
      <p v-if="scanFailure" role="alert">无法扫描当前项目，请稍后重试。</p>
      <p v-if="toggleFailure" role="alert">{{toggleFailure==='not-sent'?'上一项来源更新未提交。':toggleFailure==='unknown-other'?'上一项来源更新未确认，未自动重试。':'更新未确认，已恢复上次读取的状态。'}}</p>
      <div v-if="!grouped.length&&!loading&&!loadFailure&&!scanFailure" class="ui-card rules-empty-card" data-plate="rules">
        <DadaEmpty heading="暂无规则来源" mood="think"/>
      </div>
      <div v-if="grouped.length" class="ui-list">
        <div v-for="row in grouped" :key="row.source" class="ui-list-row" :class="{'is-muted':!row.enabled}">
          <span class="ui-list-row-icon" aria-hidden="true"><FileIcon/></span>
          <div class="ui-list-row-info">
            <div class="ui-list-row-name">{{row.label}}</div>
            <div class="ui-list-row-meta">
              <code v-for="file in row.files" :key="file" class="sb-mono">{{file}}</code>
              <span v-if="!row.files.length" class="ui-list-row-desc">当前项目未发现该来源的规则文档</span>
            </div>
          </div>
          <div class="ui-list-row-actions">
            <NSwitch :value="row.enabled" :aria-label="row.label" :disabled="toggling||locked" @update:value="v=>toggle(row.source,v)"/>
          </div>
        </div>
      </div>
    </section>
    <section v-for="[key,label,placeholder] in areas" :key="key" class="ui-section" :data-edit="key">
      <header class="ui-section-head"><div class="ui-section-head-text">
        <h2 class="ui-section-title">{{key==='workdir_rules'&&project?label+' · '+(project.name||project.path):label}}</h2>
        <div class="ui-section-desc">{{key==='global_rules'?'对所有项目生效，输入后自动保存':'只对上面选中的项目生效，输入后自动保存'}}</div>
      </div></header>
      <NInput class="sb-code-editor" :value="words[key].value" type="textarea" :rows="8" :placeholder="placeholder" :input-props="{'aria-label':label}"
        :disabled="locked||(key==='workdir_rules'&&!project)" @update:value="v=>edit(key,v)"/>
    </section>
  </div>
</template>
