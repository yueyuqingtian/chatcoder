// plan-20261217-kernel：旧客户端使用 tsc 读取兄弟目录，工作台自身排除此声明并由 vue-tsc 检查真实模板。
declare module "*.vue" {
  import type { DefineComponent } from "vue";
  const component: DefineComponent;
  export default component;
}
