<script setup lang="ts">
/**
 * plan-fix24-7：1:1 复刻老版变更卡「审查」视图（FileDiffView.tsx + panel.css）。
 * 保持零外部依赖，完整复用老版工具栏下拉模式切换、新增/删除/修改三色图例、
 * 本轮文件与修改处独立导航、IDE 行号栏 3px 竖条差异标记以及并排/单栏/整文件标记三种模式。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { NButton, NSelect, NSpin, NTooltip } from "naive-ui";
import { fileGlyph } from "../../../../client/src/plugins/fileGlyph";
import type { NativeScope } from "../../native/scope";
import {
  loadTurnReviewMode,
  saveTurnReviewMode,
  stepTurnFileReview,
  type TurnReviewMode,
  type TurnReviewState,
} from "../../native-inspector/turnFileReview";
import Glyph from "../../design/atoms/Glyph.vue";

const props = defineProps<{ scope: NativeScope; view: TurnReviewState }>();
const emit = defineEmits<{ back: []; content: [path: string] }>();

const MODE_OPTIONS: Array<{ value: TurnReviewMode; label: string }> = [
  { value: "side", label: "并排对比" },
  { value: "inline", label: "单栏对比" },
  { value: "marked", label: "整文件标记" },
];

const box = ref<HTMLElement>();
const scroller = ref<HTMLElement>();
const narrow = ref(true);
const pickedMode = ref<TurnReviewMode | undefined>(loadTurnReviewMode());
const mode = computed<TurnReviewMode>(() => pickedMode.value ?? (narrow.value ? "inline" : "side"));
const currentHunk = ref(0);

let ro: ResizeObserver | undefined;
onMounted(() => {
  if (box.value) {
    narrow.value = box.value.clientWidth < 460;
    ro = new ResizeObserver(([e]) => {
      if (e) narrow.value = e.contentRect.width < 460;
    });
    ro.observe(box.value);
  }
});
onBeforeUnmount(() => ro?.disconnect());

function setMode(next: string) {
  if (next === "side" || next === "inline" || next === "marked") {
    pickedMode.value = next;
    saveTurnReviewMode(next);
  }
}

const activeFile = computed(() => props.view.files[props.view.index]);
const fileParts = computed(() => {
  const rel = (activeFile.value?.path ?? props.view.diff?.path ?? "").replace(/\\/g, "/");
  const idx = rel.lastIndexOf("/");
  return {
    full: rel,
    name: idx >= 0 ? rel.slice(idx + 1) : rel,
    dir: idx > 0 ? rel.slice(0, idx) : "",
  };
});

type ChangeKind = "added" | "deleted" | "modified";
type DiffLine = {
  type: "ctx" | "add" | "del";
  kind?: ChangeKind;
  text: string;
  oldNo: number | null;
  newNo: number | null;
  changeIndex?: number;
};
type DiffBlock =
  | { kind: "ctx"; lines: DiffLine[] }
  | { kind: "chg"; changeKind: ChangeKind; index: number; del: DiffLine[]; add: DiffLine[] };

type DiffPart = { added?: boolean; removed?: boolean; value: string };
/** 零依赖行级 diff：裁去首尾相同行，中间段按 LCS 比较（超大规模退化为整体替换块避免卡顿）。 */
function diffLinesSimple(before: string, after: string): DiffPart[] {
  const a = before === "" ? [] : before.split("\n");
  const b = after === "" ? [] : after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const out: DiffPart[] = [];
  if (start > 0) out.push({ value: a.slice(0, start).join("\n") + "\n" });
  const ma = endA - start;
  const mb = endB - start;
  if (ma === 0 && mb === 0) return out;
  if (ma === 0) {
    out.push({ added: true, value: b.slice(start, endB).join("\n") + "\n" });
  } else if (mb === 0) {
    out.push({ removed: true, value: a.slice(start, endA).join("\n") + "\n" });
  } else if (ma * mb > 400_000) {
    out.push({ removed: true, value: a.slice(start, endA).join("\n") + "\n" });
    out.push({ added: true, value: b.slice(start, endB).join("\n") + "\n" });
  } else {
    const dp = new Int32Array((ma + 1) * (mb + 1));
    const stride = mb + 1;
    for (let i = ma - 1; i >= 0; i--) {
      for (let j = mb - 1; j >= 0; j--) {
        dp[i * stride + j] = a[start + i] === b[start + j]
          ? dp[(i + 1) * stride + j + 1] + 1
          : Math.max(dp[(i + 1) * stride + j], dp[i * stride + j + 1]);
      }
    }
    const push = (kind: "ctx" | "add" | "del", line: string) => {
      const added = kind === "add";
      const removed = kind === "del";
      const last = out[out.length - 1];
      if (last && !!last.added === added && !!last.removed === removed) last.value += line + "\n";
      else out.push({ ...(added ? { added: true } : {}), ...(removed ? { removed: true } : {}), value: line + "\n" });
    };
    let i = 0;
    let j = 0;
    while (i < ma && j < mb) {
      if (a[start + i] === b[start + j]) { push("ctx", a[start + i]); i++; j++; }
      else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) { push("del", a[start + i]); i++; }
      else { push("add", b[start + j]); j++; }
    }
    while (i < ma) { push("del", a[start + i]); i++; }
    while (j < mb) { push("add", b[start + j]); j++; }
  }
  if (endA < a.length) out.push({ value: a.slice(endA).join("\n") + "\n" });
  return out;
}

const parsed = computed(() => {
  const diff = props.view.diff;
  if (!diff || (diff.before == null && diff.after == null)) {
    return { blocks: [] as DiffBlock[], marked: [] as DiffLine[], total: 0 };
  }
  const before = (diff.before ?? "").replace(/\r\n/g, "\n");
  const after = (diff.after ?? "").replace(/\r\n/g, "\n");
  const parts = diffLinesSimple(before, after);
  const blocks: DiffBlock[] = [];
  let oldNo = 1;
  let newNo = 1;
  let changeIdx = 0;
  let pending: Extract<DiffBlock, { kind: "chg" }> | null = null;

  for (const part of parts) {
    const rawLines = part.value.split("\n");
    if (rawLines.length > 1 && rawLines[rawLines.length - 1] === "") rawLines.pop();
    if (!part.added && !part.removed) {
      pending = null;
      const lines: DiffLine[] = rawLines.map((text) => ({ type: "ctx", text, oldNo: oldNo++, newNo: newNo++ }));
      blocks.push({ kind: "ctx", lines });
    } else if (part.removed) {
      if (!pending) {
        pending = { kind: "chg", changeKind: "deleted", index: ++changeIdx, del: [], add: [] };
        blocks.push(pending);
      }
      for (const text of rawLines) {
        pending.del.push({ type: "del", text, oldNo: oldNo++, newNo: null });
      }
    } else if (part.added) {
      if (!pending) {
        pending = { kind: "chg", changeKind: "added", index: ++changeIdx, del: [], add: [] };
        blocks.push(pending);
      } else {
        pending.changeKind = "modified";
      }
      for (const text of rawLines) {
        pending.add.push({ type: "add", text, oldNo: null, newNo: newNo++ });
      }
    }
  }

  // 生成「整文件标记」行视图：与老版一致，新增/修改标竖条，纯删除位置保留红色横标提示。
  const marked: DiffLine[] = [];
  for (const block of blocks) {
    if (block.kind === "ctx") {
      marked.push(...block.lines);
    } else if (block.changeKind === "deleted") {
      marked.push({
        type: "del",
        kind: "deleted",
        text: `（此处删除了 ${block.del.length} 行原有内容，切换单栏或并排对比查看）`,
        oldNo: block.del[0]?.oldNo ?? null,
        newNo: null,
        changeIndex: block.index,
      });
    } else {
      block.add.forEach((line, idx) => {
        marked.push({
          ...line,
          kind: block.changeKind,
          changeIndex: idx === 0 ? block.index : undefined,
        });
      });
    }
  }
  return { blocks, marked, total: changeIdx };
});

function jumpChange(target: number) {
  const total = parsed.value.total;
  if (!total) return;
  const clamped = ((target - 1 + total) % total) + 1;
  currentHunk.value = clamped;
  const el = scroller.value?.querySelector<HTMLElement>(`[data-change="${clamped}"]`);
  el?.scrollIntoView({ block: "center" });
}

watch(
  () => [props.view.serial, props.view.phase, parsed.value.total] as const,
  ([, phase, total]) => {
    if (phase === "ready" && total > 0) {
      currentHunk.value = 1;
      void nextTick(() => jumpChange(1));
    } else {
      currentHunk.value = 0;
    }
  },
);

const canPrevFile = computed(() => props.view.index > 0);
const canNextFile = computed(() => props.view.index < props.view.files.length - 1);
function gotoFile(idx: number) {
  stepTurnFileReview(props.scope, idx);
}
</script>

<template>
  <section ref="box" class="file-diff-view tfd-legacy" aria-label="本轮变更审查" @keydown.esc.stop.prevent="emit('back')">
    <header class="tfd-head">
      <div class="tfd-head-main">
        <NTooltip :delay="350">
          <template #trigger>
            <NButton quaternary size="tiny" class="tfd-icon-btn" aria-label="返回文件" @click="emit('back')">
              <Glyph path="M19 12H5m6 6-6-6 6-6" :size="15" />
            </NButton>
          </template>
          返回文件
        </NTooltip>
        <component :is="fileGlyph(fileParts.name, false, false, 16)" class="tfd-file-glyph" />
        <NTooltip :delay="350">
          <template #trigger>
            <span class="tfd-file-name">{{ fileParts.name }}</span>
          </template>
          {{ fileParts.full }}
        </NTooltip>
        <span v-if="activeFile && activeFile.action === 'deleted'" class="ft-ph-deleted">已删除</span>
      </div>
      <div class="tfd-head-ops">
        <NButton
          v-if="activeFile && activeFile.action !== 'deleted'"
          size="tiny"
          quaternary
          @click="emit('content', fileParts.full)"
        >
          当前内容
        </NButton>
      </div>
    </header>

    <div v-if="view.files.length > 0" class="file-review-navigation">
      <span class="resource-origin">本轮文件</span>
      <span class="file-review-name">{{ view.index + 1 }} / {{ view.files.length }}</span>
      <span v-if="fileParts.dir" class="tfd-dir-path">{{ fileParts.dir }}</span>
      <div class="resource-actions">
        <NTooltip :delay="350">
          <template #trigger>
            <NButton quaternary size="tiny" class="tfd-icon-btn" :disabled="!canPrevFile" aria-label="上一个变更文件" @click="gotoFile(view.index - 1)">
              <Glyph path="m15 18-6-6 6-6" :size="14" />
            </NButton>
          </template>
          上一个变更文件
        </NTooltip>
        <NTooltip :delay="350">
          <template #trigger>
            <NButton quaternary size="tiny" class="tfd-icon-btn" :disabled="!canNextFile" aria-label="下一个变更文件" @click="gotoFile(view.index + 1)">
              <Glyph path="m9 18 6-6-6-6" :size="14" />
            </NButton>
          </template>
          下一个变更文件
        </NTooltip>
      </div>
    </div>

    <div class="resource-tools file-diff-toolbar">
      <NSelect
        size="small"
        class="tfd-mode-select"
        :value="mode"
        :options="MODE_OPTIONS"
        :consistent-menu-width="false"
        aria-label="变更查看模式"
        @update:value="setMode"
      />
      <span class="file-change-legend">
        <span class="added">新增</span>
        <span class="deleted">删除</span>
        <span class="modified">修改</span>
      </span>
      <div class="resource-actions">
        <NTooltip :delay="350">
          <template #trigger>
            <NButton quaternary size="tiny" class="tfd-icon-btn" :disabled="parsed.total < 1" aria-label="上一处修改" @click="jumpChange(currentHunk - 1)">
              <Glyph path="M12 19V5m-6 6 6-6 6 6" :size="14" />
            </NButton>
          </template>
          上一处修改
        </NTooltip>
        <span class="file-diff-count" role="status">{{ parsed.total ? `${Math.max(1, currentHunk)} / ${parsed.total}` : "无差异" }}</span>
        <NTooltip :delay="350">
          <template #trigger>
            <NButton quaternary size="tiny" class="tfd-icon-btn" :disabled="parsed.total < 1" aria-label="下一处修改" @click="jumpChange(currentHunk + 1)">
              <Glyph path="M12 5v14m6-6-6 6-6-6" :size="14" />
            </NButton>
          </template>
          下一处修改
        </NTooltip>
      </div>
    </div>

    <div v-if="view.phase === 'loading'" class="resource-state resource-loading" role="status">
      <NSpin size="small" />
      <span>正在读取本轮变更…</span>
    </div>
    <div v-else-if="view.phase === 'error'" class="resource-state" role="alert">
      <strong>无法读取本轮变更</strong>
      <p>{{ view.error || "请稍后重试。" }}</p>
      <NButton size="small" @click="gotoFile(view.index)">重试</NButton>
    </div>
    <div v-else-if="view.diff?.reason && view.diff.before == null && view.diff.after == null" class="resource-state">
      <strong>此文件无法进行文本对比</strong>
      <p>{{ view.diff.reason }}</p>
      <p>{{ view.diff.deleted ? "文件已删除，无法读取当前内容。" : "可切换到当前内容查看文件。" }}</p>
    </div>
    <div v-else ref="scroller" class="tfd-scroll" :class="`is-${mode}`" tabindex="0" aria-label="差异内容">
      <template v-if="mode === 'marked'">
        <div
          v-for="(line, i) in parsed.marked"
          :key="i"
          class="tfd-line"
          :class="[
            line.kind === 'added' && 'is-change-added',
            line.kind === 'modified' && 'is-change-modified',
            line.kind === 'deleted' && 'is-change-deleted is-deleted-note',
          ]"
          :data-change="line.changeIndex"
        >
          <span class="tfd-ln">{{ line.kind === "deleted" ? "—" : (line.newNo ?? "") }}</span>
          <span class="tfd-gutter" :class="line.kind && `mark-${line.kind}`" />
          <code class="tfd-code">{{ line.text || " " }}</code>
        </div>
      </template>

      <template v-else-if="mode === 'side'">
        <div class="tfd-side-table">
          <template v-for="(block, bi) in parsed.blocks" :key="bi">
            <template v-if="block.kind === 'ctx'">
              <div v-for="(line, li) in block.lines" :key="`c-${bi}-${li}`" class="tfd-pair">
                <div class="tfd-line"><span class="tfd-ln">{{ line.oldNo }}</span><span class="tfd-gutter" /><code class="tfd-code">{{ line.text || " " }}</code></div>
                <div class="tfd-line"><span class="tfd-ln">{{ line.newNo }}</span><span class="tfd-gutter" /><code class="tfd-code">{{ line.text || " " }}</code></div>
              </div>
            </template>
            <div v-else class="tfd-hunk" :data-change="block.index">
              <div v-for="n in Math.max(block.del.length, block.add.length)" :key="n" class="tfd-pair">
                <div class="tfd-line" :class="block.del[n - 1] ? (block.changeKind === 'modified' ? 'is-change-modified-old' : 'is-change-deleted') : 'is-empty'">
                  <span class="tfd-ln">{{ block.del[n - 1]?.oldNo ?? "" }}</span>
                  <span class="tfd-gutter" :class="block.del[n - 1] ? (block.changeKind === 'modified' ? 'mark-modified' : 'mark-deleted-line') : ''" />
                  <code class="tfd-code">{{ block.del[n - 1] ? block.del[n - 1].text || " " : "" }}</code>
                </div>
                <div class="tfd-line" :class="block.add[n - 1] ? (block.changeKind === 'modified' ? 'is-change-modified' : 'is-change-added') : 'is-empty'">
                  <span class="tfd-ln">{{ block.add[n - 1]?.newNo ?? "" }}</span>
                  <span class="tfd-gutter" :class="block.add[n - 1] ? (block.changeKind === 'modified' ? 'mark-modified' : 'mark-added') : ''" />
                  <code class="tfd-code">{{ block.add[n - 1] ? block.add[n - 1].text || " " : "" }}</code>
                </div>
              </div>
            </div>
          </template>
        </div>
      </template>

      <template v-else>
        <template v-for="(block, bi) in parsed.blocks" :key="bi">
          <template v-if="block.kind === 'ctx'">
            <div v-for="(line, li) in block.lines" :key="`ic-${bi}-${li}`" class="tfd-line">
              <span class="tfd-ln">{{ line.oldNo }}</span>
              <span class="tfd-ln">{{ line.newNo }}</span>
              <span class="tfd-gutter" />
              <code class="tfd-code">{{ line.text || " " }}</code>
            </div>
          </template>
          <div v-else class="tfd-hunk" :data-change="block.index">
            <div v-for="(line, di) in block.del" :key="`d-${di}`" class="tfd-line" :class="block.changeKind === 'modified' ? 'is-change-modified-old' : 'is-change-deleted'">
              <span class="tfd-ln">{{ line.oldNo }}</span>
              <span class="tfd-ln" />
              <span class="tfd-gutter mark-deleted-line" />
              <code class="tfd-code">{{ line.text || " " }}</code>
            </div>
            <div v-for="(line, ai) in block.add" :key="`a-${ai}`" class="tfd-line" :class="block.changeKind === 'modified' ? 'is-change-modified' : 'is-change-added'">
              <span class="tfd-ln" />
              <span class="tfd-ln">{{ line.newNo }}</span>
              <span class="tfd-gutter" :class="block.changeKind === 'modified' ? 'mark-modified' : 'mark-added'" />
              <code class="tfd-code">{{ line.text || " " }}</code>
            </div>
          </div>
        </template>
      </template>
    </div>

    <div v-if="view.diff?.reason" class="resource-notice">{{ view.diff.reason }}</div>
    <div v-if="view.diff?.deleted && mode === 'marked'" class="resource-notice">此文件已删除，切换单栏或并排对比查看原内容。</div>
    <div v-if="view.diff?.truncated" class="resource-notice">文件超过预览上限，当前内容已截断。</div>
  </section>
</template>

<style scoped>
.tfd-legacy { background: var(--bg-panel); height: 100%; container-type: inline-size; }
.tfd-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  min-height: 40px; padding: 6px 12px; background: var(--bg-panel); flex: none; min-width: 0;
}
.tfd-head-main { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1; }
.tfd-head-ops { display: flex; align-items: center; gap: 4px; flex: none; }
.tfd-file-glyph { flex: none; }
.tfd-file-name {
  font-size: 13px; font-weight: 500; color: var(--text-1); line-height: 1.4;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0;
}
.tfd-dir-path {
  flex: 1 1 auto; min-width: 0; font-size: 11px; color: var(--text-3);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.tfd-icon-btn { width: 24px; height: 24px; padding: 0; }
.tfd-mode-select { width: 116px; flex: none; }
.file-review-navigation { border-top: 1px solid var(--border); border-bottom: 1px solid var(--border-light, var(--border)); }
.tfd-scroll {
  flex: 1 1 0; min-height: 0; overflow: auto; background: var(--bg-panel);
  font-family: var(--font-mono); font-size: var(--fs-md, 13px); line-height: 1.55;
  overscroll-behavior: contain;
}
.tfd-side-table { min-width: max(100%, 580px); }
.tfd-pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
.tfd-pair > .tfd-line + .tfd-line { border-inline-start: 1px solid var(--border); }
.tfd-line { display: flex; align-items: stretch; min-width: 0; min-height: 22px; }
.tfd-ln {
  flex: 0 0 38px; padding: 0 6px 0 4px; text-align: end; color: var(--text-3);
  font-size: 11px; line-height: 22px; user-select: none; font-variant-numeric: tabular-nums;
  background: color-mix(in srgb, var(--bg-elevated) 55%, transparent);
}
.tfd-gutter { position: relative; flex: 0 0 8px; }
.tfd-gutter.mark-added::before { content: ""; position: absolute; left: 2px; top: 0; bottom: 0; width: 3px; background: #4f9d70; }
.tfd-gutter.mark-modified::before { content: ""; position: absolute; left: 2px; top: 0; bottom: 0; width: 3px; background: #5b92c5; }
.tfd-gutter.mark-deleted-line::before { content: ""; position: absolute; left: 2px; top: 0; bottom: 0; width: 3px; background: #c55b64; }
.tfd-gutter.mark-deleted::before { content: ""; position: absolute; left: 0; top: 50%; transform: translateY(-50%); width: 8px; height: 3px; background: #c55b64; }
.tfd-line.is-change-added { background: color-mix(in srgb, #4f9d70 12%, transparent); }
.tfd-line.is-change-modified { background: color-mix(in srgb, #5b92c5 12%, transparent); }
.tfd-line.is-change-modified-old { background: color-mix(in srgb, #c55b64 11%, transparent); }
.tfd-line.is-change-deleted { background: color-mix(in srgb, #c55b64 16%, transparent); }
.tfd-line.is-deleted-note .tfd-code { font-family: var(--font-sans); font-size: 11.5px; color: var(--error); font-style: italic; }
.tfd-line.is-empty { background: color-mix(in srgb, var(--text-1) 3%, transparent); }
.tfd-code {
  flex: 1 1 auto; min-width: 0; padding: 0 10px 0 4px; font-family: inherit;
  user-select: text;
}
.tfd-scroll.is-side .tfd-code { white-space: pre; }
.tfd-scroll.is-inline .tfd-code,
.tfd-scroll.is-marked .tfd-code { white-space: pre-wrap; overflow-wrap: anywhere; }
@container (max-width: 380px) {
  .file-change-legend { display: none; }
}
</style>
