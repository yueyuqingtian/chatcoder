import type { InstKind } from "../core/inventory";

export type Tool={name:string;description:string};
export type Projection=
  | {kind:"skill";path:string;trigger:string;length:number}
  | {kind:"connector";path:string;transport:string;tools:Tool[]}
  | {kind:"plain";path:string};
export type Resource={
  kind:InstKind;name:string;title:string;icon:string;type:string;source:string;
  enabled:boolean;description:string;detail?:Projection;error:boolean;busy:boolean;
  retry():void;close():void;remove?:()=>void;toggle?:()=>void;
  launch?():void;
  save?(draft:string):Promise<boolean>;refresh?():Promise<boolean>;
};
export type Repository={
  id:string;name:string;origin:string;count?:number;
  sync():void;forget():void;
};
export type RepositoryList={
  repos:Repository[];busy:boolean;loading:boolean;error:boolean;url:string;
  selected?:{title:string;items:{name:string;label:string;description:string;add():void}[]};
  retry():void;edit(url:string):void;create():void;close():void;
};
