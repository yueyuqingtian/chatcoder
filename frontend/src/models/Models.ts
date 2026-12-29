import {h} from "vue";
import ProviderFields from "./ProviderFields.vue";
export {default as Models} from "./Models.vue";
export {default as FormatField} from "./FormatField.vue";

// plan-20261217-kernel：仅供旧客户端的 NaiveHost 接收编译后的组件，独立工作台直接使用模板。
export function providerFields(name:string,format:string,options:{value:string;label:string}[],
  rename:(value:string)=>void,changeFormat:(value:string)=>void){
  return h(ProviderFields,{name,format,options,rename,changeFormat});
}
