import {h} from "vue";
import type {DraftFields,DraftNotice} from "../core/workflowDrafts";
import Notice from "../features/inspector/WorkflowNotice.vue";
import SaveFields from "../features/inspector/WorkflowSaveFields.vue";
export {default as PresetPicker} from "../features/inspector/WorkflowPresetPicker.vue";
import "./workflowDrafts.css";
export const notice=(v:DraftNotice)=>h(Notice,{v});
export const fields=(v:DraftFields)=>h(SaveFields,{v});
