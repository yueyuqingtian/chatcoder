// plan-core4-1228：旧接口只返回一整份补丁，必须核对路径后再显示，不能用列表下标猜测文件顺序。
function decodePath(raw:string){
  if(!raw.startsWith('"'))return raw;
  try{
    const encoded=raw.replace(/(?:\\[0-3][0-7]{2})+/g,part=>{
      const bytes=part.split("\\").slice(1).map(octal=>parseInt(octal,8));
      return JSON.stringify(new TextDecoder("utf-8",{fatal:true}).decode(new Uint8Array(bytes))).slice(1,-1);
    });
    return JSON.parse(encoded) as string;
  }catch{return "";}
}

function currentPath(line:string,path:string){
  const header=line.slice("diff --git ".length);
  if(header==="a/"+path+" b/"+path)return true;
  const quoted=header.match(/^("(?:\\.|[^"\\])*") ("(?:\\.|[^"\\])*")$/);
  return !!quoted&&decodePath(quoted[1])==="a/"+path&&decodePath(quoted[2])==="b/"+path;
}

export function selectStashPatch(patch:string,path:string|null,truncated:boolean){
  if(path===null)return {path:"",text:patch,truncated,binary:false,new:false};
  const parts=patch.split(/(?=^diff --git )/m);
  const matched=parts.filter(chunk=>{
    const rows=chunk.split(/\r?\n/);
    if(!rows[0]?.startsWith("diff --git "))return false;
    if(currentPath(rows[0],path))return true;
    for(const line of rows.slice(1)){
      if(line.startsWith("@@"))break;
      if(line.startsWith("rename to ")&&decodePath(line.slice(10))===path)return true;
      if(line.startsWith("+++ ")&&decodePath(line.slice(4).split("\t")[0])==="b/"+path)return true;
    }
    return false;
  });
  if(matched.length!==1)return;
  const text=matched[0];
  return {path,text,truncated:truncated&&parts.at(-1)===text,
    binary:/^(?:Binary files |GIT binary patch)/m.test(text),new:/^new file mode /m.test(text)};
}
