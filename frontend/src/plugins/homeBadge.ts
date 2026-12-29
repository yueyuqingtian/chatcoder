/** plan-20261216-qa-onboarding：徽章提示和位置切换。展示样例，不注入工作区、会话或提交能力。 */
import { defineComponent, h, type PropType } from "vue";
import { NButton } from "naive-ui";
import { WorkbenchTheme } from "../theme";
import { glyph } from "../design/glyph";

type Card = { id: string; char: string; caption: string; ask: string; title: string; body: string };
type Copy = Pick<Card, "ask" | "title" | "body">;
const english: Record<string, Copy> = {
  radius: { title: "A small change", body: "Describe what should look different. Let ChatCoder find the right stylesheet.",
    ask: "Round the corners of the sign-in button." },
  http500: { title: "Start with the error", body: "Paste the error. Ask what caused it and how to verify the fix.",
    ask: "Why does this endpoint return 500?" },
  "unit-test": { title: "Cover one function", body: "Start with its expected behavior, then cover the edge cases.",
    ask: "Add unit tests for parse()." },
  explain: { title: "Read before editing", body: "Walk through unfamiliar code without changing any files.",
    ask: "Explain how this scheduler works." },
  refactor: { title: "Keep the behavior", body: "Ask for a cleaner implementation and a check against the original.",
    ask: "Refactor this function without changing its behavior." },
  night: { title: "A check for tomorrow", body: "Turn a recurring check into a scheduled task.",
    ask: "Check for dependency updates every morning." },
  scaffold: { title: "Start from an empty folder", body: "Include what the first working version should do.",
    ask: "Create a small Flask project with sign-in." },
  review: { title: "One last review", body: "Ask about risks, missing tests and anything that still needs your decision.",
    ask: "Review these changes before release." },
};

export function badgeCopy(cards: readonly Card[], en: boolean) {
  return cards.map((card,i) => ({
    ...card, ...(en ? english[card.id] : {}),
    label: en ? "Badge " + (i + 1) + ": " + card.caption : "第 " + (i + 1) + " 枚：" + card.char,
  }));
}

export function badgeKey(key: string, i: number, size: number): number {
  if (key === "Home") return 0;
  if (key === "End") return size - 1;
  if (key === "ArrowLeft") return (i + size - 1) % size;
  if (key === "ArrowRight") return (i + 1) % size;
  return -1;
}

const props = {
  cards: { type: Array as PropType<ReturnType<typeof badgeCopy>>, required: true as const },
  index: { type: Number, required: true as const },
  en: { type: Boolean, required: true as const },
};

export const BadgeOptions = defineComponent({
  name: "BadgeOptions",
  props: { ...props, choose: { type: Function as PropType<(index: number) => void>, required: true as const } },
  setup(input) {
    return () => h(WorkbenchTheme, null, {
      default: () => h("div", {
        class: "es-dots", role: "group", "data-plugin": "badge-options",
        "aria-label": input.en ? "Choose a badge" : "切换徽章",
      }, input.cards.map((item,i) => h(NButton, {
        key: item.id, class: ["es-dot", { "is-on": i === input.index }], text: true,
        tabindex: i === input.index ? 0 : -1, "aria-label": item.label, "aria-current": i === input.index,
        onClick: () => input.choose(i),
      }))),
    });
  },
});

export const BadgeExamples = defineComponent({
  name: "BadgeExamples",
  props,
  setup(input) {
    // 同一格内预留最长提示的高度，切换时只更新可见项，不挤压主标题和输入框。
    return () => input.cards.map((item,i) =>
      h("div", { key: item.id, class: "es-note-sway", "data-on": String(i === input.index),
        "aria-hidden": String(i !== input.index) }, [
        h("div", { class: "es-note-card" }, [
          h("div", { class: "es-note-title" }, item.title),
          h("p", { class: "es-note-body" }, item.body),
          h("div", { class: "es-note-say" }, [glyph("draft", 13),
            h("span", input.en ? "Try: “" + item.ask + "”" : "试试说：「" + item.ask + "」")]),
        ]),
      ]));
  },
});
