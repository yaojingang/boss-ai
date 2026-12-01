#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { ownDigestQuerySchema } from '../../../packages/contracts/src/skills.js';
import { loadReportConfig, ReportClient } from './client.js';
import { createReportServer, reportToolSchema } from './mcp.js';

const [command,...args]=process.argv.slice(2);
try{
  if(!command||command==='--help'){
    process.stdout.write('boss-report report [--file <JSON文件>]\nboss-report digest [--date YYYY-MM-DD]\nboss-report mcp\n凭据：BOSS_REPORT_TOKEN_FILE（0600）或 BOSS_REPORT_TOKEN；服务地址：BOSS_REPORT_API_URL\n');
  }else{
    const client=new ReportClient(loadReportConfig(process.env));
    if(command==='mcp'){
      if(args.length) throw new Error('BOSS_REPORT_ARGUMENTS_INVALID');
      await createReportServer(client).connect(new StdioServerTransport());
    }else if(command==='report'){
      if(args.length && (args.length!==2||args[0]!=='--file')) throw new Error('BOSS_REPORT_ARGUMENTS_INVALID');
      const text=readFileSync(args.length?args[1]!:0,'utf8');
      if(Buffer.byteLength(text)>2_000_000) throw new Error('BOSS_REPORT_INPUT_TOO_LARGE');
      const parsed=reportToolSchema.safeParse(JSON.parse(text));if(!parsed.success) throw new Error('BOSS_REPORT_INPUT_INVALID');
      const {idempotency_key,...input}=parsed.data;
      process.stdout.write(JSON.stringify(await client.report(input,idempotency_key))+'\n');
    }else if(command==='digest'){
      if(args.length && (args.length!==2||args[0]!=='--date')) throw new Error('BOSS_REPORT_ARGUMENTS_INVALID');
      const parsed=ownDigestQuerySchema.safeParse(args.length?{date:args[1]}:{});if(!parsed.success) throw new Error('BOSS_REPORT_INPUT_INVALID');
      process.stdout.write(JSON.stringify(await client.digest(parsed.data.date))+'\n');
    }else throw new Error('BOSS_REPORT_ARGUMENTS_INVALID');
  }
}catch(error){
  const message=String((error as Error).message);
  process.stderr.write((/^BOSS_REPORT_[A-Z0-9_]+$/.test(message)?message:'BOSS_REPORT_FAILED')+'\n');process.exitCode=1;
}
