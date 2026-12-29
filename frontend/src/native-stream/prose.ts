/**
 * Only commit plain Markdown paragraphs separated by a blank line. Any syntax
 * whose meaning can extend to an earlier block stays in one document. The
 * final archive always takes the regular whole-document path.
 */
const complex = /[<>\\[\]$|\r]|\x60{3}|~{3}|(?:^|\n)(?:[ \t]|[-+*=_~]|\d{1,9}[.)][ \t])/;

export function prosePieces(value:string):string[]|undefined{
  if(value.length<1024||value.length>120_000||complex.test(value))return;
  const pieces:string[]=[];
  let cursor=0;
  while(cursor+768<value.length){
    const at=value.indexOf("\n\n",cursor+768);
    if(at<0)break;
    let end=at+2;
    while(value.charCodeAt(end)===10)end++;
    if(end===value.length)break;
    pieces.push(value.slice(cursor,end));
    cursor=end;
  }
  if(!pieces.length)return;
  pieces.push(value.slice(cursor));
  return pieces;
}
