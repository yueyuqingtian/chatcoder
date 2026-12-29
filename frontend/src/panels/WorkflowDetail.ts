export interface Attempt {
  no: number;
  state: string;
  heading: string;
  time: string;
  reason: string | null;
}

export { default as WorkflowDetail } from "../features/inspector/WorkflowDetail.vue";
