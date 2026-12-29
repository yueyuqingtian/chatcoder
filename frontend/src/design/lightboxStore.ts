import {reactive} from "vue";

type ImageEntry={src:string;alt:string};
export const lightboxState=reactive({
  open:false,src:"",alt:"",items:[] as ImageEntry[],index:0,
});
function allowed(src:string){
  return /^(?:https?:\/\/|blob:|chatcoder-ui:\/\/|data:image\/(?:png|jpeg|gif|webp|bmp|avif);base64,|\/(?!\/))/i.test(src);
}
export function openGallery(images:ImageEntry[],index=0){
  const current=images[index];
  if(!current||!allowed(current.src))return;
  const items=images.filter(i=>allowed(i.src));
  Object.assign(lightboxState,{items,index:items.indexOf(current),...current,open:true});
}
export function stepImage(delta:number){
  const index=lightboxState.index+delta;
  const item=lightboxState.items[index];
  if(item)Object.assign(lightboxState,{index,...item});
}
export function openLightbox(src:string,alt=""){openGallery([{src,alt}]);}
export function closeLightbox(){
  Object.assign(lightboxState,{open:false,items:[],index:0,src:"",alt:""});
}
