import { render } from "katex";
import "katex/dist/katex.min.css";

/** 每段使用独立宏环境；禁止自定义链接、网络图片与信任型 HTML 扩展。 */
export function formula(expression:string,displayMode:boolean){
  const staging=document.createElement("span");
  try{
    render(expression,staging,{
      displayMode,output:"htmlAndMathml",throwOnError:true,trust:false,
      strict:"error",maxSize:16,maxExpand:500,macros:{},globalGroup:false,
    });
    if(staging.querySelector("a,img,.katex-error"))return;
    return staging;
  }catch{return;}
}
