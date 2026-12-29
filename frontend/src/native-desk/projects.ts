import { computed, defineComponent, h, nextTick, onBeforeUnmount, ref, watch, type PropType } from "vue";
import { NButton, NInput, NPopover } from "naive-ui";
import { type ProjectOut } from "../../../client/src/api/client";
import { openCreateProject } from "../features/project/projectDialogStore";
import { scopeProp } from "./contract";
import { WorkspaceChoices } from "../plugins/workspaceChoices";
import { glyph } from "../design/glyph";
import { GLYPHS } from "../../../client/src/components/iconkit/glyphs";

export const projectName = (p: ProjectOut) => p.name?.trim() || p.path.split(/[\\/]/).filter(Boolean).pop() || p.path;
const folder = "M3 6a2 2 0 0 1 2-2h5l3 3h6a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z";

/** 首页项目切换器。旧版使用锚点浮层，列表不会遮住整页，也不会把切换动作变成全屏模态框。 */
export const ProjectPicker = defineComponent({
  props: { ...scopeProp, addOnly: Boolean, label: String, modelValue: Number as PropType<number|null>, disabled: Boolean },
  emits: { "update:modelValue": (id:number) => Number.isSafeInteger(id) },
  setup(p, { expose, emit }) {
    // plan-co25-1 协作只预选本次目标，不能触发常规工作区的项目导航。
    const selected = computed(() => p.modelValue === undefined ? p.scope.projectId : p.modelValue);
    const shown = ref(false), query = ref(""), active = ref(0), keyboard = ref(true);
    const anchor = ref<HTMLElement>();
    const above=ref(false),room=ref(320);
    let source: Element | undefined;
    function measure(){
      if (!source?.isConnected) return;
      const rect=source.getBoundingClientRect();
      const below=window.innerHeight-rect.bottom;
      above.value=below<420 && rect.top>below;
      room.value=Math.max(56,Math.min(320,(above.value?rect.top:below)-118));
    }
    function place(event:MouseEvent){
      if (shown.value) {shown.value=false;return;}
      source=event.currentTarget as Element;
      measure();
      open();
    }
    // plan-fix21-1 进入动画期间焦点还在触发按钮，Esc 也应立即生效。
    function escape(e:KeyboardEvent){
      if(e.key!=="Escape" || e.isComposing || e.keyCode===229 || !shown.value)return;
      e.preventDefault();
      e.stopPropagation();
      shown.value=false;
      if(source instanceof HTMLElement)source.focus({preventScroll:true});
    }
    watch(shown,(value,_,cleanup)=>{
      if(!value)return;
      window.addEventListener("keydown",escape,true);
      window.addEventListener("resize",measure);
      cleanup(()=>{
        window.removeEventListener("keydown",escape,true);
        window.removeEventListener("resize",measure);
      });
    },{flush:"sync"});
    const choices = computed(() => p.scope.projects.filter(x => !x.archived &&
      (projectName(x) + " " + x.path).toLowerCase().includes(query.value.toLowerCase())));
    expose({ openAdd: addProject });
    let alive = true;
    onBeforeUnmount(() => { alive = false; });

    function addProject() {
      if (!alive || p.disabled) return;
      if (p.modelValue === undefined) openCreateProject();
      else openCreateProject(id => {
        if (alive && !p.disabled) emit("update:modelValue",id);
      });
    }
    function open(create = false) {
      if (!alive) return;
      query.value = "";
      if (create || p.addOnly || !choices.value.length) {
        shown.value = false;
        addProject();
        return;
      }
      keyboard.value = true;
      active.value = Math.max(0, choices.value.findIndex(x => x.id === selected.value));
      shown.value = true;
    }
    function focus() { if(shown.value)anchor.value?.querySelector<HTMLInputElement>("input")?.focus(); }
    function pick(index: number) {
      const target = choices.value[index];
      if (!target || p.disabled) return;
      if (p.modelValue === undefined) p.scope.selectProject(target.id);
      else emit("update:modelValue",target.id);
      shown.value = false;
    }
    function key(e: KeyboardEvent) {
      if (!(e.target instanceof HTMLInputElement) || e.isComposing || e.keyCode === 229 || e.ctrlKey || e.altKey || e.metaKey) return;
      if (e.key === "Enter") {
        e.preventDefault();
        if (!e.repeat) pick(active.value);
        return;
      }
      if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) return;
      e.preventDefault();
      keyboard.value = true;
      const n = choices.value.length;
      if (n) active.value = e.key === "Home" ? 0 : e.key === "End" ? n - 1 : (n + active.value + (e.key === "ArrowUp" ? -1 : 1)) % n;
    }
    return () => {
      const current = p.scope.projects.find(v => v.id === selected.value && !v.archived);
      const en = p.scope.language === "en", listId = "desk-project-options", item = choices.value[active.value];
      const add = en ? "Add project" : "新建项目", choose = en ? "Choose project" : "切换项目";
      const empty = p.modelValue !== undefined && !p.addOnly && p.scope.projects.some(v => !v.archived)
        ? (en ? "Choose project" : "选择项目") : add;
      const trigger = h(NButton, {
        size: "small", quaternary: true, onClick: place, disabled:p.disabled,
        class: "desk-project-picker", "aria-haspopup": "dialog", "aria-expanded": shown.value,
        "aria-label": p.label || (current ? choose + " · " + projectName(current) : empty),
      }, {
        default: () => [
          glyph("project", 15, folder),
          h("span", { class: "es-ws-name" }, p.label || (current ? projectName(current) : empty)),
          !p.addOnly && glyph("down", 12, "m6 9 6 6 6-6"),
        ],
      });
      return h(NPopover, {
        trigger: "manual", show: shown.value, raw: true, showArrow: false, animated: true, flip:true,
        placement: above.value?"top-start":"bottom-start", class: "desk-project-pop",
        style:{width:"min(360px, calc(100vw - 24px))",padding:"0",background:"transparent",boxShadow:"none"},
        onClickoutside: () => { shown.value = false; },
        onAfterEnter: focus, onUpdateShow: (v: boolean) => { shown.value = v; },
      }, {
        trigger: () => trigger,
        default: () => h("div", { ref: anchor, class: "cc-ws-pop ui-pop", role: "dialog", "aria-label": choose, onKeydown: key }, [
          h("div", { class: "pop-search desk-project-search" }, [
            glyph("search",14,GLYPHS.search),
            h(NInput, {
              value: query.value, clearable: true,
              placeholder: en ? "Search by name or path" : "搜索名称或路径",
              inputProps: {
                role: "combobox", "aria-label": choose, "aria-expanded": "true",
                "aria-controls": listId, "aria-activedescendant": item ? listId + "-" + item.id : undefined,
              },
              onUpdateValue: (v: string) => { query.value = v; active.value = 0; keyboard.value = true; },
            }),
          ]),
          choices.value.length
            ? h(WorkspaceChoices, {
                model: {
                  items: choices.value, listId, label: choose,
                  selected: selected.value, active: active.value,
                  height: room.value, keyboard: keyboard.value,
                  geometry: innerWidth + "-" + innerHeight,
                },
                events: {
                  pick,
                  point: i => { keyboard.value = false; active.value = i; },
                  display: i => ({
                    name: projectName(choices.value[i]),
                    icon: { name: "folder", d: folder, size: 16, stroke: 1.7 },
                    color: "var(--text-2)",
                  }),
                },
              })
            : h("p", { class: "pop-empty", role: "status" }, en ? "No project found" : "没有匹配的项目"),
          h("div", { class: "pop-sep" }),
          h("button", { type: "button", class: "pop-item", onClick: () => { shown.value = false; void nextTick(addProject); } }, [
            h("span", { class: "pop-item-icon" }, glyph("plus", 15, "M12 5v14M5 12h14")),
            h("span", { class: "pop-item-title" }, add),
          ]),
        ]),
      });
    };
  },
});
