export type Kind="plugin"|"skill"|"connector"|"microapp";
export type Sort="hot"|"new";
export type Choice<T extends string>={key:T;label:string;count?:number};
export type TopBar={
  kinds:Choice<Kind>[];kind:Kind;query:string;spinning:boolean;uploading?:boolean;packagePending?:boolean;
  changeKind(kind:Kind):void;search(query:string):void;refresh():void;manage():void;create():void;
};
export type Filters={
  labels:Choice<string>[];category:string;sort:Sort;left:boolean;right:boolean;
  select(code:string):void;setSort(value:Sort):void;mount(el:unknown):void;
};
export type Listing={
  id:string;title:string;author?:string;description:string;category:string;featured:boolean;
  icon?:string;tone:string;installed:boolean;enabled:boolean;busy:boolean;locked:boolean;recent:boolean;
  resolveConflict?():void;view():void;failed():void;install():void;toggle?():void;remove?():void;removeText:string;
};
export type Detail=Listing & {
  label:string;version?:string|null;downloads?:number|null;tags:string[];skills:string[];source?:string;
  path?:string;guidance:boolean;connector:boolean;manage():void;external?():void;close():void;
};
export type Group={
  key:string;label:string;count:number;get(index:number):Listing;keyFor?(index:number):string;
};
export type Shelf={
  sections:Group[];loading:boolean;pending:boolean;error:boolean;query:string;label:string;
  have:number;total:number;more:boolean;retry():void;next():void;
};
export type ConnectorForm={
  which:"connector";loading:boolean;pending:boolean;json:string;error:string|null;
  edit(value:string):void;scan():void;cancel():void;submit():void;
};
export type ImportForm=ConnectorForm|{
  which:"plugin"|"skill";loading:boolean;path:string;url:string;mode:"copy"|"link";
  setPath(value:string):void;setUrl(value:string):void;setMode(mode:"copy"|"link"):void;
  pick():void;scan():void;cancel():void;submit():void;
};
