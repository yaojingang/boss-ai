import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadReportConfig, ReportClient } from '../src/client.js';

describe('boss-report client', () => {
  it('requires HTTPS remotely and accepts a loopback development origin without URL credentials', () => {
    expect(loadReportConfig({ BOSS_REPORT_TOKEN: 'boss_'+'x'.repeat(43) }).url).toBe('http://127.0.0.1:5198');
    for(const url of ['http://example.com','https://user:secret@example.com','file:///tmp/file','https://example.com/?token=secret']) expect(()=>loadReportConfig({ BOSS_REPORT_API_URL:url,BOSS_REPORT_TOKEN:'boss_'+'x'.repeat(43) })).toThrow('BOSS_REPORT_CONFIG_INVALID');
    expect(()=>loadReportConfig({})).toThrow('BOSS_REPORT_TOKEN_REQUIRED');
  });
  it('loads a private credential file and refuses ambiguous or broadly readable credentials', () => {
    const dir=mkdtempSync(join(tmpdir(),'boss-report-'));const path=join(dir,'token');
    try{writeFileSync(path,'boss_'+'x'.repeat(43),{mode:0o600});expect(loadReportConfig({BOSS_REPORT_TOKEN_FILE:path}).token).toHaveLength(48);
      chmodSync(path,0o644);expect(()=>loadReportConfig({BOSS_REPORT_TOKEN_FILE:path})).toThrow('BOSS_REPORT_TOKEN_FILE_PRIVATE');
      expect(()=>loadReportConfig({BOSS_REPORT_TOKEN_FILE:path,BOSS_REPORT_TOKEN:'value'})).toThrow('BOSS_REPORT_CONFIG_INVALID');
    }finally{rmSync(dir,{recursive:true,force:true});}
  });
  it('sends an idempotent report and rejects redirect responses without exposing credentials', async () => {
    const transport=vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(JSON.stringify({id:'task',status:'accepted'}),{status:200})).mockResolvedValueOnce(new Response('secret upstream body',{status:302}));
    const client=new ReportClient({url:'https://example.com',token:'boss_'+'x'.repeat(43)},transport);
    expect(await client.report({external_id:'work-1',title:'交付',project:'产品',status:'done',next:[],artifacts:[]},'receipt-1')).toEqual({id:'task',status:'accepted'});
    expect(transport.mock.calls[0]![1]).toMatchObject({redirect:'error',headers:{'Idempotency-Key':'receipt-1'}});
    await expect(client.digest('2026-11-13')).rejects.toThrow('BOSS_REPORT_HTTP_302');
  });
});
