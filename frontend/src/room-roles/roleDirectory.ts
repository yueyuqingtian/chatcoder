import { computed, h, ref, watch } from "vue";
import { NButton, NInput } from "naive-ui";
import type { Role } from "./shared";
import { createRoleFilter, rolePageSize as size } from "../core/roleText";

// 新建房间和角色库共享分页，不向搜索索引传入执行提示词。筛选不改变角色分工。
export function useRoleDirectory<T extends { role: Role }>(all: () => T[]) {
  const query = ref("");
  const page = ref(1);
  const filter = createRoleFilter<T>(item => item.role);
  const filtered = computed(() => filter(all(), query.value));
  const pages = computed(() => Math.max(1, Math.ceil(filtered.value.length / size)));
  const visible = computed(() => {
    const start = (page.value - 1) * size;
    return filtered.value.slice(start, start + size);
  });
  watch(pages, n => { page.value = Math.min(n, page.value); });
  function controls() {
    if (all().length <= size && !query.value) return null;
    const n = filtered.value.length;
    const step = (label: string, delta: number, disabled: boolean) => h(NButton, {
      size: "small", disabled, "aria-label": "角色" + label,
      onClick: () => { page.value = Math.min(pages.value, Math.max(1, page.value + delta)); },
    }, { default: () => label });
    return h("div", { key: "finder", class: "wb-role-finder", role: "search", "aria-label": "查找角色" }, [
      h(NInput, {
        size: "small", clearable: true, value: query.value,
        placeholder: "按名称、定位或职责查找", inputProps: { "aria-label": "搜索角色" },
        onUpdateValue: (value: string) => { query.value = value; page.value = 1; },
      }),
      h("small", { role: "status" }, n ? n + " 个角色" +
        (pages.value > 1 ? " · " + page.value + " / " + pages.value + " 页" : "") : "没有匹配的角色"),
      pages.value > 1 && h("div", [
        step("上一页", -1, page.value <= 1), step("下一页", 1, page.value >= pages.value),
      ]),
    ]);
  }
  return { visible, controls };
}
