export {default as LocalExtensions} from "../installed/LocalExtensions.vue";
export type SlotChoice={
  label:string;slot:string;active:string;pending?:string;
  modules:{id:string;name:string;description:string}[];
  choose(id:string):boolean;
};
export type ManifestEntry={id:string;name:string;description:string;slot:string};
