import { mkdirSync,readFileSync,readdirSync,writeFileSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root=fileURLToPath(new URL('../',import.meta.url));
const escape=value=>value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;');
function inline(value){
  return escape(value).replace(/`([^`]+)`/g,'<code>$1</code>').replace(/\[([^\]]+)\]\(([^)]+)\)/g,(_,label,target)=>{
    if(!/^(?:https:\/\/|[a-z0-9-]+\.(?:md|html)(?:#[a-z0-9-]+)?$|#[a-z0-9-]+$)/i.test(target))throw new Error('UNSAFE_DOCUMENT_LINK');
    return `<a href="${target.replace(/\.md(?=#|$)/,'.html')}">${label}</a>`;
  });
}
/** 文档仅使用标题、段落、列表、表格和代码块，原始 HTML 始终转义。 */
export function renderMarkdown(text){
  const result=[];let code=null,list=false,table=false;
  const close=()=>{if(list){result.push('</ul>');list=false;}if(table){result.push('</tbody></table></div>');table=false;}};
  for(const line of text.split('\n')){
    if(line.startsWith('```')){if(code!==null){result.push('<pre><code>'+escape(code.join('\n'))+'</code></pre>');code=null;}else{close();code=[];}continue;}
    if(code!==null){code.push(line);continue;}
    if(!line.trim()){close();continue;}
    if(/^\|[\s|:-]+\|$/.test(line))continue;
    if(line.startsWith('|')){const cells=line.slice(1,line.lastIndexOf('|')).split('|').map(c=>inline(c.trim()));if(!table){close();result.push('<div class="table-wrap"><table><thead><tr>'+cells.map(c=>'<th>'+c+'</th>').join('')+'</tr></thead><tbody>');table=true;}else result.push('<tr>'+cells.map(c=>'<td>'+c+'</td>').join('')+'</tr>');continue;}
    if(line.startsWith('- ')){if(!list){close();result.push('<ul>');list=true;}result.push('<li>'+inline(line.slice(2))+'</li>');continue;}
    close();const heading=/^(#{1,3}) (.+)$/.exec(line);
    if(heading){const level=heading[1].length;result.push(`<h${level}>${inline(heading[2])}</h${level}>`);}else result.push('<p>'+inline(line)+'</p>');
  }
  close();if(code!==null)throw new Error('UNCLOSED_DOCUMENT_CODE_BLOCK');return result.join('\n');
}
export function buildGuide({source=join(root,'guide'),output=join(root,'apps/web/dist/help')}={}){
  mkdirSync(output,{recursive:true});const files=readdirSync(source).filter(f=>f.endsWith('.md')).sort();
  const pages=files.map(file=>({file,title:readFileSync(join(source,file),'utf8').split('\n')[0].replace(/^# /,'')}));
  const css=':root{font-family:system-ui,sans-serif;color:#16181d;background:#f6f8fc;line-height:1.75}body{margin:0}header{padding:20px 32px;background:white;border-bottom:1px solid #e6eaf0}header a{font-weight:700;text-decoration:none;color:#16181d}.layout{display:grid;grid-template-columns:220px minmax(0,900px);gap:32px;max-width:1200px;margin:auto;padding:32px}nav a{display:block;padding:8px 12px;color:#536480;text-decoration:none}nav a[aria-current]{background:#eaf0ff;border-radius:8px;color:#0f62fe}main{background:white;border:1px solid #e6eaf0;border-radius:12px;padding:24px 32px;min-width:0}a{color:#0f62fe}h1{font-size:28px}h2{font-size:21px;margin-top:32px}h3{font-size:17px}pre{background:#11151c;color:#e5eaf2;padding:18px;border-radius:8px;overflow:auto}code{font-family:ui-monospace,monospace;overflow-wrap:anywhere}pre code{overflow-wrap:normal}table{border-collapse:collapse;width:100%;font-size:14px}th,td{padding:10px;text-align:left;border-bottom:1px solid #e6eaf0}.table-wrap{overflow:auto}@media(max-width:720px){.layout{grid-template-columns:1fr;padding:16px;gap:16px}nav{display:flex;flex-wrap:wrap}main{padding:18px}header{padding:16px}}';
  writeFileSync(join(output,'style.css'),css);
  for(const page of pages){const nav=pages.map(p=>`<a href="${p.file.replace('.md','.html')}"${p.file===page.file?' aria-current="page"':''}>${escape(p.title)}</a>`).join('');writeFileSync(join(output,page.file.replace('.md','.html')),`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(page.title)} · BOSS AI</title><link rel="stylesheet" href="style.css"><header><a href="index.html">BOSS AI · 使用文档</a></header><div class="layout"><nav aria-label="文档导航">${nav}</nav><main>${renderMarkdown(readFileSync(join(source,page.file),'utf8'))}</main></div></html>`);}
  return{pages:pages.length,output};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))process.stdout.write(JSON.stringify(buildGuide())+'\n');
