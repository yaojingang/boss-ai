import { InMemoryTransport,type JSONRPCMessage } from '@modelcontextprotocol/server';
import { describe,expect,it,vi } from 'vitest';
import { createReportServer } from '../src/mcp.js';

async function connect(client:Parameters<typeof createReportServer>[0]){
  const server=createReportServer(client);const [wire,transport]=InMemoryTransport.createLinkedPair();
  const waiting=new Map<number,{resolve:(result:Record<string,unknown>)=>void;reject:(error:Error)=>void}>();let id=0;
  wire.onmessage=(message:JSONRPCMessage)=>{if('id'in message&&typeof message.id==='number'){const pending=waiting.get(message.id);if(pending){waiting.delete(message.id);if('result'in message)pending.resolve(message.result as Record<string,unknown>);else pending.reject(new Error('MCP_PROTOCOL_ERROR'));}}};
  await wire.start();await server.connect(transport);
  const rpc=<T>(method:string,params:Record<string,unknown>={}):Promise<T>=>new Promise((resolve,reject)=>{const request=++id;const timer=setTimeout(()=>{waiting.delete(request);reject(new Error('MCP_TIMEOUT'));},5000);waiting.set(request,{resolve:result=>{clearTimeout(timer);resolve(result as T);},reject:error=>{clearTimeout(timer);reject(error);}});void wire.send({jsonrpc:'2.0',id:request,method,params}).catch(reject);});
  await rpc('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'boss-tests',version:'1.0.0'}});await wire.send({jsonrpc:'2.0',method:'notifications/initialized'});
  return {rpc,close:async()=>{await wire.close();await server.close();}};
}
describe('boss-report MCP',()=>{
  it('offers only self-scoped tools and forwards a validated idempotent report',async()=>{
    const client={report:vi.fn().mockResolvedValue({id:'task',status:'accepted'}),digest:vi.fn().mockResolvedValue({date:'2026-11-13'})};const mcp=await connect(client);
    try{const listing=await mcp.rpc<{tools:{name:string;annotations:{readOnlyHint:boolean}}[]}>('tools/list');expect(listing.tools.map(tool=>tool.name).sort()).toEqual(['get_my_digest','report_task']);
      const input={external_id:'work-1',title:'交付',project:'产品',status:'done',idempotency_key:'receipt-1'};
      expect(await mcp.rpc('tools/call',{name:'report_task',arguments:input})).toMatchObject({structuredContent:{id:'task',status:'accepted'}});
      expect(client.report).toHaveBeenCalledWith({external_id:'work-1',title:'交付',project:'产品',status:'done',next:[],artifacts:[]},'receipt-1');
      expect(await mcp.rpc('tools/call',{name:'get_my_digest',arguments:{date:'2026-11-13'}})).toMatchObject({structuredContent:{date:'2026-11-13'}});expect(client.digest).toHaveBeenCalledWith('2026-11-13');
    }finally{await mcp.close();}
  });
  it('returns safe tool errors and rejects a spoofed member or organization',async()=>{
    const client={report:vi.fn().mockRejectedValue(new Error('private credential')),digest:vi.fn().mockRejectedValue(new Error('BOSS_REPORT_HTTP_401'))};const mcp=await connect(client);
    try{const result=await mcp.rpc('tools/call',{name:'report_task',arguments:{external_id:'work',title:'交付',project:'产品',status:'done',idempotency_key:'receipt'}});expect(result).toMatchObject({isError:true,content:[{text:'BOSS_REPORT_FAILED'}]});
      expect(await mcp.rpc('tools/call',{name:'get_my_digest',arguments:{}})).toMatchObject({isError:true,content:[{text:'BOSS_REPORT_HTTP_401'}]});
      const before=client.report.mock.calls.length;
      const invalid=await mcp.rpc('tools/call',{name:'report_task',arguments:{external_id:'work',title:'交付',project:'产品',status:'done',idempotency_key:'receipt',member_id:'other'}});expect(invalid).toMatchObject({isError:true});expect(client.report.mock.calls).toHaveLength(before);
    }finally{await mcp.close();}
  });
});
