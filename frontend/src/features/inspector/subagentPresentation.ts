import { computed, ref, watch, type ShallowRef } from "vue";
import type { api } from "../../../../client/src/api/client";

type Line = Awaited<ReturnType<typeof api.listSessionSubagents>>[number];

// plan-align23-2 检索和翻页只作用于当前面板的展示副本，不改变已核对的历史线程。
export function useSubagentPresentation(rows: ShallowRef<Line[]>, size: number, label: (row: Line) => string) {
  const filter = ref("");
  const page = ref(1);
  const needle = computed(() => filter.value.toLocaleLowerCase().trim());
  const filtered = computed(() => rows.value.filter(row => !needle.value ||
    [row.name, row.task_title, row.subagent_role, row.workflow?.node_title, label(row)]
      .join(" ").toLocaleLowerCase().includes(needle.value)));
  const pagedItems = computed(() => filtered.value.slice((page.value - 1) * size, page.value * size));
  watch(needle, () => { page.value = 1; });
  watch(filtered, list => { page.value = Math.max(1, Math.min(page.value, Math.ceil(list.length / size))); });
  return { filter, page, needle, filtered, pagedItems };
}
