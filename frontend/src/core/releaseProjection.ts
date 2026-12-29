/** plan-20261217-dot-b2v：发布者内容不能继承聊天中的文件打开、脚本、自动图片或 IPC 能力。 */
export type ReleaseInput={
  type:string;value?:string;children?:ReleaseInput[];url?:string;alt?:string|null;
  identifier?:string;ordered?:boolean|null;depth?:number;
};
const tags={
  paragraph:"p",strong:"strong",emphasis:"em",delete:"del",blockquote:"blockquote",
  listItem:"li",inlineCode:"code",code:"pre",break:"br",thematicBreak:"hr",
} as const;
type Element=typeof tags[keyof typeof tags] | "ol" | "ul" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
export type ReleaseMark=string|{tag:Element;children:ReleaseMark[]}|{href:string;children:ReleaseMark[]};

export function releaseUrl(raw:string){
  if(raw.length>2048||!/^https:\/\/[^/\\?#\s]+/i.test(raw)||/[\u0000-\u0020\u007f\\]/.test(raw))return "";
  try {
    const url=new URL(raw);
    if(url.protocol!=="https:"||url.username||url.password||raw.split(/[/?#]/)[2]?.includes("@"))return "";
    return url.href;
  } catch {return "";}
}

export function projectRelease(source:string,parse:(source:string)=>ReleaseInput):ReleaseMark[]{
  if(source.length>48000)return [source];
  try{
    const tree=parse(source);
    const refs=new Map<string,string>();
    for(const node of tree.children??[]){
      if(node.type==="definition"&&node.identifier&&!refs.has(node.identifier))refs.set(node.identifier,node.url??"");
    }
    let remaining=3000;
    function visit(node:ReleaseInput,depth:number):ReleaseMark[]{
      if(--remaining<0||depth>24)throw Error("说明排版超出上限");
      const children=()=>node.children?.flatMap(n=>visit(n,depth+1))??[];
      switch(node.type){
        case "text":return [node.value??""];
        case "html":case "definition":return [];
        case "image":case "imageReference":return [node.alt??""];
        case "link":case "linkReference":{
          const href=releaseUrl(node.url??refs.get(node.identifier??"")??"");
          const label=children();
          return href?[{href,children:label.length?label:[href]}]:label;
        }
        case "list":return [{tag:node.ordered?"ol":"ul",children:children()}];
        case "heading":{
          const levels=["h1","h2","h3","h4","h5","h6"] as const;
          return [{tag:levels[(node.depth??2)-1]??"h2",children:children()}];
        }
        default:{
          const parts=node.value!=null?[node.value]:children();
          if(!Object.hasOwn(tags,node.type))return parts;
          return [{tag:tags[node.type as keyof typeof tags],children:parts}];
        }
      }
    }
    return visit(tree,0);
  }catch{return [source];}
}
