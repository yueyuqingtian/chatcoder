// plan-align23-1 借用预览已有的 PDF Worker，按页提取用户本次选择文件的可复制文字。
export async function extractPdf(file: File, current:()=>boolean) {
  const {getDocument,GlobalWorkerOptions,workerUrl}=await import("../../../client/src/components/panel/PdfSource");
  GlobalWorkerOptions.workerSrc=workerUrl;
  const assets=new URL(import.meta.env.BASE_URL+"pdf-assets/",document.baseURI).href;
  const job=getDocument({data:new Uint8Array(await file.arrayBuffer()),cMapUrl:assets+"cmaps/",cMapPacked:true,
    standardFontDataUrl:assets+"standard_fonts/",wasmUrl:assets+"wasm/"});
  try{
    const doc=await job.promise;
    const pages:string[]=[];
    let left=32000;
    for(let n=1;n<=Math.min(200,doc.numPages)&&left>0;n++){
      if(!current())return;
      const page=await doc.getPage(n);
      try{
        const {items}=await page.getTextContent();
        const raw=items.map(i=>"str" in i?i.str+(i.hasEOL?"\n":" "):"").join("").trim();
        const part=raw.slice(0,left).replace(/[\ud800-\udbff]$/,"");
        pages.push(part);left-=part.length;
        if(part.length<raw.length)break;
      }finally{page.cleanup();}
    }
    return {pages,total:doc.numPages,partial:pages.length<doc.numPages||left<=1};
  }finally{await job.destroy().catch(()=>{});}
}
