import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { idempotencyKeySchema } from '../../../packages/contracts/src/sources.js';
import { taskReportSchema } from '../../../packages/contracts/src/skills.js';
import type { ReportClient } from './client.js';

export const reportToolSchema=taskReportSchema.omit({member_id:true}).extend({idempotency_key:idempotencyKeySchema.describe('本次汇报的稳定幂等键，重试时保持一致')});
export function createReportServer(client:Pick<ReportClient,'report'|'digest'>):McpServer{
  const server=new McpServer({name:'boss-report-mcp-server',version:'0.1.0'});
  const result=async(work:()=>Promise<Record<string,unknown>>)=>{
    try{const value=await work();return {content:[{type:'text' as const,text:JSON.stringify(value)}],structuredContent:value};}
    catch(error){const message=String((error as Error).message);return {isError:true,content:[{type:'text' as const,text:/^BOSS_REPORT_(HTTP_\d{3}|CONNECTION_FAILED|INVALID_RESPONSE)$/.test(message)?message:'BOSS_REPORT_FAILED'}]};}
  };
  server.registerTool('report_task',{title:'汇报本人任务',description:'向 BOSS AI 汇报绑定成员的任务标题、项目、状态、产出和下一步。用户授权汇报时调用；external_id 标识任务，idempotency_key 标识本次更新，重试保持不变。',inputSchema:reportToolSchema,annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:true}},async({idempotency_key,...input})=>result(()=>client.report(input,idempotency_key)));
  server.registerTool('get_my_digest',{title:'查询本人日报',description:'查询令牌绑定成员在组织业务日的日报。省略日期时使用组织时区的今天。',inputSchema:z.object({date:z.iso.date().optional()}).strict(),annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:true}},async({date})=>result(()=>client.digest(date)));
  return server;
}
