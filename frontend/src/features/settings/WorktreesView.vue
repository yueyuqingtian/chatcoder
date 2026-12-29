<script setup lang="ts">
import SettingIcon from "../../design/atoms/SettingIcon.vue";
/** S18 工作树设置页：按页并发展开项目工作树、定位未提交变更、防过期仓库候选覆盖与强删名称二次核对。 */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import { NButton, NCheckbox, NInput, NModal, NPagination, NTag, NTooltip } from "naive-ui";
import {
  hasConfirmedTreeDirty,
  isTreeStatusUnavailable,
  preselected,
  projectLabel,
  projectSize,
  readVisible,
  repoMemberStatusLabel,
  sameTarget,
  searchable,
  treeSize,
  treeStatusTags,
  type Mutation,
  type Project,
  type Repo,
  type Tree,
  type WorktreesHost,
} from "../../core/worktrees";
import { removalIssue } from "../../core/worktreeReceipt";
import { directoryRowWitness } from "../../core/worktreeDirectory";
import { focusIn } from "../../design-support/scopeRail";
import PrintGuide from "../../design/PrintGuide.vue";
import "../../plugins/worktrees.css";
import "../../design-support/tree-ledger.css";

defineOptions({ name: "WorktreesView" });
const props = defineProps<{ host: WorktreesHost }>();

type Intent = { kind: "new"; project: Project } | { kind: "clean" } | { kind: "drop"; tree: Tree; project: Project };

const root = ref<HTMLElement>();
const touchActionRow = ref<string>();
const cursor = ref(-1);
const projects = shallowRef<Project[]>([]);
const details = shallowRef<Record<number, Tree[] | null>>({});
const query = ref("");
const page = ref(1);
const perTree = ref<Record<number, number>>({});
const listing = ref(false);
const failed = ref(false);
const busy = ref(false);
const notice = ref("");
const problem = ref("");
const blocked = ref(false);
const intent = shallowRef<Intent>();
const repos = shallowRef<Repo[]>([]);
const picked = shallowRef(new Set<string>());
const name = ref("");
const branch = ref("");
const force = ref(false);
const confirmName = ref("");
const discovering = ref(false);
const discoveryFailed = ref(false);

const matches = computed(() => searchable(projects.value, query.value));
const visible = computed(() => matches.value.slice((page.value - 1) * projectSize, page.value * projectSize));
// 仅遍历当前项目页已读取的工作树。查找未提交变更不触发第二轮网络请求。
const changes = computed(() => visible.value.flatMap((p) => (details.value[p.id] || [])
  .flatMap((item, i) => (hasConfirmedTreeDirty(item) ? [{ project: p.id, id: item.id, page: Math.floor(i / treeSize) + 1 }] : []))));

const modalTitle = computed(() => {
  const op = intent.value;
  if (!op) return "";
  if (op.kind === "new") return `在「${projectLabel(op.project)}」下新建工作树`;
  return op.kind === "clean" ? "清理失效工作树？" : "删除工作树？";
});
const modalConfirmLabel = computed(() => {
  const op = intent.value;
  if (!op) return "";
  if (op.kind === "new") return "创建工作树";
  if (op.kind === "clean") return "确认清理";
  return force.value ? "确认强制删除" : "确认删除";
});

let indexRequest: AbortController | undefined;
let pageRequest: AbortController | undefined;
let modalRequest: AbortController | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let active = true;

function cancelPage() {
  if (timer) clearTimeout(timer);
  pageRequest?.abort();
  details.value = {};
  perTree.value = {};
  cursor.value = -1;
}

function changePage(next: number, wait = 0) {
  touchActionRow.value = undefined;
  if (!active) return;
  cancelPage();
  page.value = Math.min(Math.max(1, next), Math.max(1, Math.ceil(matches.value.length / projectSize)));
  const start = () => {
    pageRequest = new AbortController();
    void readVisible(visible.value, pageRequest.signal, props.host.list, (id, rows) => {
      details.value = { ...details.value, [id]: rows };
    });
  };
  if (wait) timer = setTimeout(start, wait);
  else start();
}

async function refresh() {
  touchActionRow.value = undefined;
  if (!active) return;
  indexRequest?.abort();
  cancelPage();
  indexRequest = new AbortController();
  const { signal } = indexRequest;
  listing.value = true;
  failed.value = false;
  try {
    const list = await props.host.projects(signal);
    if (signal.aborted) return;
    projects.value = list;
    changePage(page.value);
  } catch {
    if (!signal.aborted) failed.value = true;
  } finally {
    if (!signal.aborted) listing.value = false;
  }
}

onMounted(() => {
  // 标题/空白同样能关闭当前触摸操作；只在工作树页面挂载期间监听，不拦截默认行为。
  document.addEventListener("click", revealTouchActions, true);
  void refresh();
});
onBeforeUnmount(() => {
  document.removeEventListener("click", revealTouchActions, true);
  active = false;
  cancelPage();
  indexRequest?.abort();
  modalRequest?.abort();
});

function openWorktree(tree:Tree,parent:Project) {
  const rows=details.value[parent.id];
  const stillListed=directoryRowWitness(()=>active&&!listing.value&&!intent.value&&visible.value.includes(parent)&&
    !!rows&&details.value[parent.id]===rows&&pagedTrees(parent.id).includes(tree)&&
    rows.filter(row=>row.id===tree.id).length===1&&tree.parent_project_id===parent.id);
  props.host.preview(tree.path,{tree,parent,stillListed});
}

function nextDirty() {
  const list = changes.value;
  if (!list.length) return;
  cursor.value = (cursor.value + 1) % list.length;
  const hit = list[cursor.value];
  perTree.value[hit.project] = hit.page;
  focusIn(root, `[data-project="${hit.project}"] [data-tree="${hit.id}"] strong`);
}

function closeModal() {
  if (busy.value) return;
  modalRequest?.abort();
  intent.value = undefined;
  problem.value = "";
}

async function discover(project: Project) {
  modalRequest?.abort();
  modalRequest = new AbortController();
  const { signal } = modalRequest;
  discoveryFailed.value = false;
  discovering.value = true;
  repos.value = [];
  picked.value = new Set();
  try {
    const items = await props.host.repos(project.id, signal);
    if (signal.aborted) return;
    repos.value = items;
    picked.value = preselected(items);
  } catch {
    if (!signal.aborted) discoveryFailed.value = true;
  } finally {
    if (!signal.aborted) discovering.value = false;
  }
}

function openIntent(next: Intent) {
  if (busy.value || intent.value) return;
  notice.value = "";
  problem.value = "";
  name.value = "";
  branch.value = "";
  confirmName.value = "";
  force.value = false;
  blocked.value = false;
  intent.value = next;
  if (next.kind === "new") void discover(next.project);
}

function toggleRepo(path: string, checked: boolean) {
  const copy = new Set(picked.value);
  if (checked) copy.add(path);
  else copy.delete(path);
  picked.value = copy;
}

const canSubmit = computed(() => {
  const current = intent.value;
  if (!current || busy.value || blocked.value || !active) return false;
  if (current.kind === "new") return !discovering.value && !discoveryFailed.value && picked.value.size > 0;
  if (current.kind === "drop" && force.value) return Boolean(current.tree.name) && confirmName.value === current.tree.name;
  return true;
});

async function submit() {
  const current = intent.value;
  if (!current || !canSubmit.value) return;
  busy.value = true;
  problem.value = "";
  try {
    let result: Mutation;
    if (current.kind === "new") {
      result = await props.host.create(current.project.id, name.value.trim(), branch.value.trim(), Array.from(picked.value));
    } else if (current.kind === "drop") {
      modalRequest = new AbortController();
      const list = await props.host.list(current.project.id, modalRequest.signal);
      if (!active) return;
      if (!list.some((t) => sameTarget(current.tree, t))) {
        problem.value = "工作树已更改或不存在。请取消操作并刷新列表。";
        return;
      }
      result = await props.host.drop(current.tree.id, force.value);
    } else {
      result = await props.host.clean();
    }
    intent.value = undefined;
    notice.value = result.notice;
    // 写入已生效；刷新失败不得引导再次提交同一个写请求。
    try {
      await props.host.refresh(result.detached);
    } catch {
      notice.value += " 侧栏未更新，请重新加载。";
      if (!active) props.host.failed();
    }
    await refresh();
  } catch (error) {
    if (!active) {
      props.host.failed();
      return;
    }
    const reason = current.kind === "drop" ? removalIssue(error) : "";
    if (reason) {
      blocked.value = true;
      force.value = false;
      confirmName.value = "";
    }
    problem.value = reason || (current.kind === "drop"
      ? "未能删除。请检查未提交的变更、分支与目录状态。"
      : "操作未确认，请先刷新列表核对结果。");
  } finally {
    busy.value = false;
  }
}

function treeTags(item: Tree) {
  return treeStatusTags(item);
}

function pagedTrees(projectId: number) {
  const list = details.value[projectId];
  if (!list) return [];
  const current = perTree.value[projectId] ?? 1;
  return list.slice((current - 1) * treeSize, current * treeSize);
}

function setProjectTreePage(projectId: number, n: number) {
  touchActionRow.value = undefined;
  perTree.value[projectId] = n;
  focusIn(root, `[data-project="${projectId}"] h3`);
}

function clearSearch() {
  query.value = "";
  changePage(1);
  focusIn(root, ".wt-toolbar input");
}

function onSearchUpdate(v: string) {
  query.value = v;
  changePage(1, 220);
}

function onProjectPageChange(n: number) {
  changePage(n);
  focusIn(root, "section h3");
}

// 纯触摸不依赖浏览器模拟 hover；首触行只显露该行操作，不调用任何宿主能力。
function revealTouchActions(event: MouseEvent) {
  if (!(event instanceof PointerEvent) || event.pointerType !== "touch" || !(event.target instanceof Element)) return;
  const row = root.value?.contains(event.target) ? event.target.closest<HTMLElement>("[data-tree]") : null;
  const action = event.target.closest("button,a,input");
  if (row && action) return;
  touchActionRow.value = row?.dataset.tree;
}
</script>

<template>
  <div ref="root" class="wb-worktrees">
    <div class="wt-toolbar" :hidden="projects.length<=projectSize && !query">
      <NInput v-if="projects.length>projectSize || query"
        :value="query"
        :input-props="{ 'aria-label': '查找项目' }"
        clearable
        size="small"
        placeholder="按项目名或路径筛选"
        :disabled="busy || listing || failed"
        @update:value="onSearchUpdate"
      />
      <Teleport defer to="#native-page-actions">
      <NButton size="small" quaternary :disabled="busy || listing || failed" @click="openIntent({ kind: 'clean' })">
        清理失效项
      </NButton>
      <NButton size="small" :disabled="busy || listing" @click="void refresh()"><SettingIcon name="reload"/>刷新</NButton>
      </Teleport>
    </div>

    <p v-if="notice" role="status">{{ notice }}</p>

    <p v-if="listing" role="status">正在读取项目…</p>
    <p v-else-if="failed" role="alert">未能读取项目，请刷新重试。</p>
    <template v-else-if="!matches.length">
      <template v-if="query">
        <PrintGuide kind="search" label="未找到匹配项目。" detail="请检查项目名或路径。" />
        <div>
          <NButton size="small" @click="clearSearch">清除筛选</NButton>
        </div>
      </template>
      <div v-else class="ui-card wt-empty-card"><PrintGuide kind="worktrees" label="还没有项目" detail="先在左侧添加一个 git 项目，就能在这里给它开并行工作树"/></div>
    </template>
    <template v-else>
      <div v-if="matches.length>projectSize" class="wt-head">
        <small>共 {{ matches.length }} 个项目</small>
        <NButton v-if="changes.length" size="small" :disabled="busy" @click="nextDirty">
          定位未提交（本页 {{ changes.length }}）
        </NButton>
        <NPagination
          v-if="matches.length > projectSize"
          :page="page"
          :item-count="matches.length"
          :page-size="projectSize"
          size="small"
          :page-slot="5"
          @update:page="onProjectPageChange"
        />
      </div>

      <div class="wt-projects">
      <section v-for="project in visible" :key="project.id" :data-project="project.id" class="ui-section">
        <div class="wt-head ui-section-head">
          <div>
            <!-- plan-r0108-1：路径提示改用 NTooltip，消除原生 title 属性 -->
            <NTooltip :delay="250">
              <template #trigger>
                <h3 class="ui-section-title" tabindex="-1">
                  {{ projectLabel(project) + (details[project.id] ? ` · ${details[project.id]!.length} 个工作树` : "") }}
                </h3>
              </template>
              {{ project.path }}
            </NTooltip>
          </div>
          <NButton size="small" quaternary :disabled="busy" @click="openIntent({ kind: 'new', project })"><SettingIcon name="plus"/>新建工作树</NButton>
        </div>

        <small v-if="details[project.id] === undefined" role="status">正在读取状态…</small>
        <small v-else-if="details[project.id] === null" role="alert">状态查询失败，请刷新列表。</small>
        <PrintGuide v-else-if="!details[project.id]!.length" kind="worktrees" label="该项目还没有工作树" detail="新建后会在左侧面板作为独立工作区出现"/>
        <template v-else>
          <div class="ui-list wt-list">
          <div
            v-for="item in pagedTrees(project.id)"
            :key="item.id"
            class="wt-item ui-list-row"
            :data-tree="item.id"
            :data-touch-actions-open="touchActionRow === String(item.id) ? '' : undefined"
            :data-dirty="Boolean(item.dirty)"
            :data-status-unavailable="isTreeStatusUnavailable(item) ? 'true' : undefined"
          >
            <span class="ui-list-row-icon" aria-hidden="true"><SettingIcon name="branches" :size="15"/></span>
            <div class="ui-list-row-info">
              <div class="wt-line ui-list-row-name"><strong tabindex="-1">{{ item.name }}</strong></div>
              <div class="ui-list-row-desc">分支 {{ item.branch || (isTreeStatusUnavailable(item) ? "无法核对" : "—") }} · <code class="sc-mono">{{ item.path }}</code></div>
              <p v-if="isTreeStatusUnavailable(item) && item.repos?.length" class="wt-branch">
                成员状态：{{ item.repos.map((member) => `${member.name}（${repoMemberStatusLabel(member)}，分支 ${member.branch || "无法核对"}）`).join("、") }}
              </p>
              <div v-if="treeTags(item).length" class="ui-list-row-meta"><NTag v-for="tag in treeTags(item)" :key="tag" size="small" :bordered="false">{{ tag }}</NTag></div>
            </div>
            <div class="wt-acts ui-list-row-actions">
              <span class="wt-secondary" aria-label="工作树操作">
                <NTooltip :delay="250"><template #trigger><NButton size="tiny" quaternary circle :disabled="busy" aria-label="从主工作区更新"
                  @click="host.merge(item,'from_main',refresh)"><SettingIcon name="download"/></NButton></template>把主工作区的改动更新到该工作树</NTooltip>
                <NTooltip :delay="250"><template #trigger><NButton size="tiny" quaternary circle :disabled="busy" aria-label="打开目录"
                  @click="openWorktree(item,project)"><SettingIcon name="folderOpen"/></NButton></template>打开目录</NTooltip>
                <NTooltip :delay="250"><template #trigger><NButton size="tiny" type="error" quaternary circle :disabled="busy" aria-label="删除工作树"
                  @click="openIntent({kind:'drop',tree:item,project})"><SettingIcon name="delete"/></NButton></template>删除工作树</NTooltip>
              </span>
              <NTooltip :delay="250"><template #trigger><NButton size="small" secondary :disabled="busy"
                @click="host.merge(item,'to_main',refresh)">合并到主工作区</NButton></template>合并该工作树的改动到主工作区</NTooltip>
            </div>
          </div>
          </div>

          <NPagination
            v-if="details[project.id]!.length > treeSize"
            :page="perTree[project.id] ?? 1"
            :item-count="details[project.id]!.length"
            :page-size="treeSize"
            size="small"
            :page-slot="5"
            @update:page="(n: number) => setProjectTreePage(project.id, n)"
          />
        </template>
      </section>
      </div>
    </template>

    <div v-if="!listing&&!failed&&matches.length&&matches.length<=projectSize&&changes.length" class="wt-dirty-footer"><NButton size="small" quaternary :disabled="busy" @click="nextDirty">定位未提交（本页 {{changes.length}}）</NButton></div>

    <NModal
      v-if="intent"
      :show="true"
      preset="card"
      :title="modalTitle"
      class="wb-tree-modal"
      :closable="!busy"
      :mask-closable="!busy"
      :close-on-esc="!busy"
      @update:show="(v: boolean) => { if (!v) closeModal(); }"
    >
      <div class="wt-body">
        <template v-if="intent.kind === 'new'">
          <p>为每个选中的仓库创建一个工作树。若有子仓库，默认只选有提交的子仓库。</p>
          <p v-if="discovering" role="status">正在读取仓库…</p>
          <div v-else-if="discoveryFailed" role="alert">
            无法读取仓库。
            <NButton size="small" @click="void discover(intent.project)">重试</NButton>
          </div>
          <p v-else-if="!repos.length">未找到可用的 Git 仓库。</p>
          <div v-else class="wt-options">
            <NCheckbox
              v-for="repo in repos"
              :key="repo.path"
              :checked="picked.has(repo.path)"
              :disabled="busy || !repo.has_commits"
              @update:checked="(checked: boolean) => toggleRepo(repo.path, checked)"
            >
              <strong>{{ repo.name + (repo.is_root ? " · 项目根" : "") }}</strong>
              <p>{{ (repo.has_commits ? `分支 ${repo.branch || "—"}` : "尚无提交，不可用") + ` · ${repo.path}` }}</p>
            </NCheckbox>
          </div>
          <NInput
            :value="name"
            :input-props="{ 'aria-label': '工作树名称' }"
            clearable
            size="small"
            placeholder="工作树名称（留空自动生成）"
            :disabled="busy"
            @update:value="(v: string) => { name = v; }"
          />
          <NInput
            :value="branch"
            :input-props="{ 'aria-label': '分支名' }"
            clearable
            size="small"
            placeholder="分支名（留空自动生成）"
            :disabled="busy"
            @update:value="(v: string) => { branch = v; }"
          />
        </template>

        <template v-else-if="intent.kind === 'drop'">
          <strong>{{ intent.tree.name }} · {{ intent.tree.branch || (isTreeStatusUnavailable(intent.tree) ? "分支无法核对" : "工作树分支") }}</strong>
          <p>{{ intent.tree.path }}</p>
          <p v-if="isTreeStatusUnavailable(intent.tree)" role="status">当前无法核对完整 Git 状态；删除前请自行确认是否存在未保存的本地改动。</p>
          <p>此操作会移除工作树登记。普通模式可能永久删除目录、本地分支、关联会话与消息；留存模式会将目录另存并保留分支。默认不丢弃未提交的更改。</p>
          <NCheckbox
            :checked="force"
            :disabled="busy || blocked"
            :aria-disabled="busy || blocked"
            @update:checked="(v: boolean) => { force = v; confirmName = ''; }"
          >
            强制删除，放弃未提交的更改
          </NCheckbox>
          <p v-if="force">请输入工作树名称「{{ intent.tree.name }}」确认。</p>
          <NInput
            v-if="force"
            :value="confirmName"
            :input-props="{ 'aria-label': '确认名称' }"
            clearable
            size="small"
            placeholder="工作树名称"
            :disabled="busy"
            @update:value="(v: string) => { confirmName = v; }"
          />
        </template>

        <p v-else>
          将从所有项目中移除失效工作树登记，关联会话和消息可能一起删除。若磁盘或共享目录尚未连接，请先取消并检查路径。
        </p>

        <p v-if="problem" role="alert">{{ problem }}</p>
      </div>

      <template #footer>
        <div class="wt-acts">
          <NButton size="small" :disabled="busy" @click="closeModal">取消</NButton>
          <NButton
            size="small"
            :type="intent.kind === 'new' ? 'primary' : 'error'"
            :disabled="!canSubmit"
            @click="void submit()"
          >
            {{ modalConfirmLabel }}
          </NButton>
        </div>
      </template>
    </NModal>
  </div>
</template>
<style scoped>
/* 对齐老版项目间的设置栈间距。筛选、分页、定位未提交不参与卡间距。 */
.wt-projects{display:grid;min-width:0;gap:var(--sp-6,20px);}
.wt-projects>section.ui-section[data-project]{padding:0;gap:8px;border:0;background:transparent;}
.wt-secondary {display:inline-flex;align-items:center;gap:3px;}
.wt-secondary>span,.wt-acts>span {display:inline-flex;}
.wt-projects>section[data-project]>.ui-section-head{padding:0 2px;background:transparent;min-height:28px;row-gap:6px;}
.wt-projects>section[data-project]>.ui-section-head .n-button{height:28px;min-height:28px;}
.wb-worktrees .wt-list>.wt-item{margin:0;align-items:center;padding:14px 16px;gap:var(--sp-4);border:0;border-bottom:1px solid var(--border-light);border-radius:0;background:transparent;}
.wb-worktrees .wt-list>.wt-item:last-child{border-bottom:0;}
/* 旧版数据标签高20px；与 Naive 控件在设置域内对齐，不改变其他页的标签大小。 */
.wb-worktrees .wt-list .ui-list-row-meta>.n-tag{height:20px;min-height:20px;font-size:11px;line-height:1;}
.wb-worktrees .wt-list>.wt-item:hover{background:var(--surface);}
.wb-worktrees .wt-list .wt-secondary{gap:2px;}
.wb-worktrees .wt-list .wt-secondary .n-button{width:24px;height:24px;min-height:24px;}
.wb-worktrees .wt-list .wt-acts>span:last-child>.n-button{height:28px;min-height:28px;}
@container(max-width:640px){.wb-worktrees .wt-list>.wt-item{flex-direction:row;flex-wrap:wrap;}.wb-worktrees .wt-list .wt-acts{margin-inline-start:auto;}}
.wt-dirty-footer {justify-self:start;}
@media(hover:hover) and (pointer:fine) {
  .wt-item:not(:hover):not(:focus-within) .wt-secondary {opacity:0;pointer-events:none;}
}
@media(hover:none), (pointer:coarse) {
  /* 隐藏的次级按钮不能点击，但原生 Tab 与辅助技术仍可使用；焦点进入时立即显露。 */
  .wt-item:not([data-touch-actions-open]):not(:focus-within) .wt-secondary {opacity:0;pointer-events:none;}
}
@media(prefers-reduced-motion:no-preference) {.wt-secondary{transition:opacity var(--dur-fast,120ms);}}
@media(forced-colors:active){.wt-item .wt-secondary{opacity:1!important;pointer-events:auto!important;}}
</style>
