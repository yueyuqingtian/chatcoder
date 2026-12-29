import { defineComponent, h, onMounted, onBeforeUnmount, ref, watch, type PropType } from "vue";
import { NButton, NCollapseTransition } from "naive-ui";
import { minimalMotion } from "../core/motion";
import { glyph, type Glyph } from "../plugins/rowTip";
import "./systemRows.css";

const chevron: Glyph = { d: "M9 18 15 12 9 6", name: "chevron-right", stroke: 1.8, size: 14 };

/** 短标签纯文字。遇到超长模型名，可从当前行展开或直接选取原文，不弹二层窗口。 */
export const DividerLine = defineComponent({
  name: "DividerLine",
  props: {
    id: { type: String, required: true },
    en: Boolean,
    label: { type: String, required: true },
    kind: { type: String, required: true },
  },
  setup(p) {
    const expanded = ref(false);
    const clipped = ref(false);
    const label = ref<HTMLElement | null>(null);
    let observer: ResizeObserver | undefined;
    function measure() {
      const el = label.value;
      if (!el || expanded.value) return;
      clipped.value = el.scrollHeight > el.clientHeight + 1;
    }
    let frame = 0;
    onMounted(() => {
      observer = new ResizeObserver(() => {
        if (!frame) frame = requestAnimationFrame(() => { frame = 0; measure(); });
      });
      if (label.value) observer.observe(label.value);
    });
    onBeforeUnmount(() => {
      observer?.disconnect();
      if (frame) cancelAnimationFrame(frame);
    });
    watch(() => p.label, () => { expanded.value = false; }, { flush: "sync" });
    watch(() => [p.label, expanded.value], measure, { flush: "post" });

    return () => {
      const full = expanded.value;
      const verb = p.en ? (full ? "Collapse label" : "Read full label") : (full ? "收起说明" : "展开完整说明");
      const line = () => h("span", { class: "turn-divider-line", "aria-hidden": "true" });
      return h("div", {
        class: ["turn-item turn-item-divider", p.kind, { "is-open": full }],
        "data-transcript-system": "vue",
      }, [
        line(),
        h("span", { class: "turn-divider-text", ref: label, dir: "auto", id: p.id }, p.label),
        (clipped.value || full) && h(NButton, {
          class: "wb-line-more", quaternary: true, size: "tiny",
          "aria-label": verb, "aria-expanded": full, "aria-controls": p.id,
          onClick: () => { expanded.value = !full; },
          onKeydown: (e: KeyboardEvent) => {
            if (e.key === "Escape" && expanded.value) {
              e.preventDefault();
              e.stopPropagation();
              expanded.value = false;
            }
          },
        }, { default: () => glyph(chevron) }),
        line(),
      ]);
    };
  },
});

export const NoticeLine = defineComponent({
  name: "WorkflowNoticeLine",
  props: {
    id: { type: String, required: true },
    en: Boolean,
    title: { type: String, required: true },
    body: { type: String, required: true },
    workflow: { type: Object as PropType<Glyph>, required: true },
  },
  setup(p) {
    const expanded = ref(false);
    const host = ref<HTMLElement | null>(null);
    function close(e: KeyboardEvent) {
      if (!expanded.value || e.key !== "Escape" || e.isComposing) return;
      e.stopPropagation();
      e.preventDefault();
      expanded.value = false;
      host.value?.querySelector<HTMLButtonElement>("button.wf-notice-row")?.focus({ preventScroll: true });
    }
    return () => {
      const open = expanded.value;
      const titleId = p.id + "-title";
      const body = () => h("div", {
        id: p.id, class: "wf-notice-body", role: "region", tabindex: open ? 0 : -1,
        "aria-labelledby": titleId, dir: "auto",
      }, p.body);
      return h("div", {
        ref: host, class: "tc-node wf-notice", "data-transcript-system": "vue",
        onKeydown: close,
      }, [
        h(NButton, {
          text: true, class: ["tc-row has-output wf-notice-row", { expanded: open }],
          "aria-expanded": open, "aria-controls": open ? p.id : undefined,
          onClick: () => { expanded.value = !open; },
        }, { default: () => [
          h("span", { class: "tc-icon" }, [glyph(p.workflow)]),
          h("span", { class: "tc-verb" }, p.en ? "Workflow" : "工作流"),
          h("span", { class: "tc-query wf-notice-title", id: titleId, dir: "auto" }, p.title),
          h("span", { class: "wb-notice-chevron", "aria-hidden": "true" }, [glyph(chevron)]),
        ] }),
        minimalMotion() ? (open ? body() : null)
          : h(NCollapseTransition, { show: open }, { default: body }),
      ]);
    };
  },
});
