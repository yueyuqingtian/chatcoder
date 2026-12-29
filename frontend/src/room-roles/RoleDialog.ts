import { defineComponent, h, nextTick, onBeforeUnmount, ref, shallowRef, type PropType } from "vue";
import { NButton, NModal } from "naive-ui";
import { ROLE_COLORS, ReviewRoleError, matchingRoleValues, type RoleDraft } from "../core/roleWrites";
import { roleForm, type RoleForm } from "./Library";
import "./settings.css";

export type RoleSelection =
  | { kind: "create" | "edit"; label: string; initial: RoleDraft; save(values: RoleDraft): Promise<string> }
  | { kind: "remove"; label: string; remove(): Promise<void> };

export const RoleDialog = defineComponent({
  name: "RoleDialog",
  props: {
    selection: { type: Object as PropType<RoleSelection>, required: true },
    close: { type: Function as PropType<(message?: string) => void>, required: true },
  },
  setup({ selection, close }) {
    const remove = selection.kind === "remove";
    const create = selection.kind === "create";
    const title = remove ? "删除自定义角色" : create ? "新增自定义角色" : "编辑角色 · " + selection.label;
    const confirm = remove ? "确认删除" : create ? "创建角色" : "保存修改";
    const initial = selection.kind === "remove" ? null : selection.initial;
    const draft = shallowRef(initial);
    const body = ref<HTMLElement>();
    const saving = ref(false);
    const review = ref(false);
    const problem = ref("");
    const discard = ref(false);
    let retired = false;
    onBeforeUnmount(() => { retired = true; });
    const dirty = () => !!draft.value && !!initial && !matchingRoleValues(draft.value, initial);

    function change(patch: Partial<RoleDraft>) {
      if (!draft.value || saving.value || review.value) return;
      discard.value = false;
      problem.value = "";
      draft.value = { ...draft.value, ...patch };
    }
    function cancel() {
      if (saving.value || retired) return;
      if (discard.value) { discard.value = false; return; }
      if (dirty() && !review.value) discard.value = true;
      else close();
    }
    function blocked() {
      return review.value || saving.value || discard.value || (!remove && !draft.value?.name.trim());
    }
    async function submit() {
      if (retired || blocked()) return;
      saving.value = true;
      problem.value = "";
      try {
        let message: string;
        if (selection.kind === "remove") {
          await selection.remove();
          message = "已删除角色「" + selection.label + "」";
        } else {
          if (!draft.value) return;
          const name = await selection.save(draft.value);
          message = (create ? "已新增自定义角色「" : "已更新角色「") + name + "」";
        }
        if (!retired) close(message);
      } catch (err) {
        if (retired) return;
        review.value = err instanceof ReviewRoleError;
        problem.value = err instanceof Error ? err.message : String(err);
        await nextTick();
        body.value?.querySelector('[role="alert"]')?.scrollIntoView({ block: "nearest" });
      } finally {
        if (!retired) saving.value = false;
      }
    }
    function fields(values: RoleDraft): RoleForm {
      return {
        fields: [
          { label: "角色名称", limit: 60, value: values.name, set: name => change({ name }),
            hint: "例如：移动端开发 / 文档撰写 / 数据库架构" },
          { label: "一句话定位", limit: 240, value: values.description, set: description => change({ description }),
            hint: "简要说明角色负责什么工作" },
          { label: "核心职责范围", limit: 1200, rows: 2, value: values.responsibilities,
            set: responsibilities => change({ responsibilities }), hint: "如：整理文档结构、统一术语和校对示例" },
          { label: "角色执行提示词（自动注入对应成员）", limit: 4000, rows: 4, value: values.system_prompt,
            set: system_prompt => change({ system_prompt }), hint: "写下该角色处理任务时需要遵循的要求。" },
        ],
        colors: [...ROLE_COLORS], color: values.color, pick: value => {
          const color = ROLE_COLORS.find(option => option.value === value);
          if (color) change({ color: color.value });
        },
        plan: values.can_plan, allow: can_plan => change({ can_plan }),
        error: problem.value, saving: saving.value, review: review.value,
      };
    }
    function footer() {
      if (discard.value) return h("div", { class: "wb-role-footer", role: "alert" }, [
        h("span", "放弃尚未保存的修改？"),
        h(NButton, { size: "small", onClick: cancel }, { default: () => "继续编辑" }),
        h(NButton, { size: "small", type: "error", onClick: () => close() }, { default: () => "放弃并关闭" }),
      ]);
      return h("div", { class: "wb-role-footer" }, [
        h(NButton, { size: "small", onClick: cancel, disabled: saving.value },
          { default: () => review.value ? "返回角色列表" : "取消" }),
        !review.value && h(NButton, {
          size: "small", onClick: submit, type: remove ? "error" : "primary",
          disabled: blocked(), loading: saving.value,
        }, { default: () => confirm }),
      ]);
    }
    return () => h(NModal, {
      preset: "card", show: true, "aria-label": title, class: "wb-role-dialog",
      maskClosable: !saving.value && !dirty(), closable: !saving.value, closeOnEsc: !saving.value,
      onUpdateShow: (visible: boolean) => { if (!visible) cancel(); },
    }, {
      header: () => h("div", { class: "wb-role-title" }, title),
      default: () => h("div", { ref: body, class: "wb-role-body" }, remove ? [
        h("p", "确认删除「" + selection.label + "」？删除后无法在新的分工中选用该角色。"),
        problem.value && h("div", { role: "alert", class: "co-acct-err" }, problem.value),
      ] : [
        h("p", "配置角色职责与执行指引，规划者将依据角色分工自动指派任务步骤。"),
        draft.value && roleForm(fields(draft.value)),
      ]),
      footer,
    });
  },
});
