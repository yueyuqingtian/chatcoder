/** 标题、路径与会话命令只消费当前页投影。编辑中的文字不经过宿主全局重绘。 */
import { defineComponent, h, nextTick, onBeforeUnmount, type PropType, type VNode } from "vue";
import { NTooltip } from "naive-ui";
import { glyph } from "../design/glyph";

export interface Heading {
  title: string;
  project?: { label: string; path: string };
  branch?: string;
  worktree: { label: string; hint: string; open?: () => void };
  rename: { label: string; initial: string | null; end(value: string | null, keyboard: boolean): void };
}

export interface Commands {
  rename: { label: string; invoke(): void };
  archive: { label: string; disabled?: string; invoke(): void };
  remove: { label: string; invoke(): void };
}

const paths = {
  project: "M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM3 10h18",
  tree: "M6 4v12m2 2a2 2 0 1 1-4 0 2 2 0 1 1 4 0Zm12-12a2 2 0 1 1-4 0 2 2 0 1 1 4 0Zm-2 2v1a6 6 0 0 1-6 6H6",
  edit: "M4 17 16 5a2 2 0 0 1 3 3L7 20H4Zm10-10 3 3",
  archive: "M3 4h18v4H3zM5 8v12h14V8m-9 4h4",
  remove: "M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7",
};

function tip(text: string, child: () => VNode) {
  return h(NTooltip, { delay: 340, placement: "bottom", keepAliveOnHover: false,
    style: { maxWidth: "min(480px, calc(100vw - 28px))", overflowWrap: "anywhere", pointerEvents: "none" } },
    { trigger: child, default: () => text });
}

function location(kind: "project" | "worktree", path: string, label: string, icon: string) {
  return tip(path, () => h("span", { class: "titlebar-workspace-project", "data-location":kind, "aria-description": path },
    [glyph("", 14, icon), h("span", label)]));
}

export const SessionHeading = defineComponent({
  name: "SessionHeading",
  props: { model: { type: Object as PropType<Heading>, required: true } },
  setup(props) {
    let active: HTMLInputElement | null = null;
    onBeforeUnmount(() => { active = null; });
    function end(event: Event, cancel: boolean, keyboard: boolean) {
      if (!active || active !== event.currentTarget) return;
      const text = active.value.trim();
      active = null;
      props.model.rename.end(cancel || !text ? null : text, keyboard);
    }
    function editor(model: Heading, initial: string) {
      return h("input", {
        type: "text", class: "ui-input titlebar-rename", "aria-label": model.rename.label,
        spellcheck: false,
        onVnodeMounted: node => {
          const input = node.el as HTMLInputElement;
          input.value = initial;
          active = input;
          void nextTick(() => {
            if (active !== input || !input.isConnected || input.closest("[inert]")) return;
            input.focus({ preventScroll: true });
            input.select();
          });
        },
        onVnodeBeforeUnmount: () => { active = null; },
        onBlur: (e: FocusEvent) => end(e, false, false),
        onKeydown: (e: KeyboardEvent) => {
          if (e.isComposing || e.keyCode === 229 || (e.key !== "Escape" && e.key !== "Enter")) return;
          e.preventDefault();
          e.stopPropagation();
          end(e, e.key === "Escape", true);
        },
      });
    }
    return () => {
      const m = props.model;
      return [
        m.rename.initial !== null ? editor(m, m.rename.initial) :
          h("span", { class: "titlebar-workspace-title" }, m.title),
        m.project && location("project", m.project.path, m.project.label, paths.project),
        m.branch && location("worktree", m.branch, m.worktree.label, paths.tree),
        m.worktree.open && tip(m.worktree.hint, () => h("button", {
          class: "tb-wt-btn", type: "button", "aria-label": m.worktree.label, onClick: m.worktree.open,
        }, [glyph("", 13, paths.tree), h("span", m.worktree.label)])),
      ];
    };
  },
});

export function titleCommands(m: Commands) {
  const action = (command: Commands["archive"], path: string, danger = false) =>
    h("button", { type: "button", role: "menuitem", tabindex: -1, disabled: !!command.disabled,
      class: ["context-menu-item", { danger, disabled: !!command.disabled }],
      "aria-description": command.disabled, onClick: command.disabled ? undefined : command.invoke },
    [glyph("", 13, path), command.label]);
  return h("div", { class: "wb-pass", "data-title-actions": "vue" }, [
    action(m.rename, paths.edit),
    m.archive.disabled ? tip(m.archive.disabled, () => action(m.archive, paths.archive)) :
      action(m.archive, paths.archive),
    h("div", { class: "context-menu-divider", role: "separator" }),
    action(m.remove, paths.remove, true),
  ]);
}
