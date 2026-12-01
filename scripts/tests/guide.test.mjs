import { expect,it } from 'vitest';
import { renderMarkdown,buildGuide } from '../build-guide.mjs';
import { mkdtempSync,readFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
it('escapes HTML, renders supported Markdown and refuses executable links',()=>{
  const html=renderMarkdown('# 安装\n\n<script>bad()</script>\n\n[接口](integrations.md)\n\n```sh\necho "hello"\n```\n\n- 采集器\n- 权限\n\n| 字段 | 内容 |\n| --- | --- |\n| a | b |');
  expect(html).toContain('&lt;script&gt;');expect(html).toContain('integrations.html');expect(html).toContain('<pre>');expect(html).toContain('<table>');
  expect(()=>renderMarkdown('[bad](javascript:alert)')).toThrow('UNSAFE_DOCUMENT_LINK');
});
it('builds a standalone site with local navigation and all installation topics',()=>{
  const dir=mkdtempSync(join(tmpdir(),'boss-guide-'));try{const result=buildGuide({output:dir});expect(result.pages).toBeGreaterThanOrEqual(5);expect(readFileSync(join(dir,'index.html'),'utf8')).toContain('collector.html');}finally{rmSync(dir,{recursive:true,force:true});}
});
