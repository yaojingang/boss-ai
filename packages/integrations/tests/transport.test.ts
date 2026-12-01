import { expect,it } from 'vitest';
import { readJson } from '../src/liekan/transport.js';
it('bounds streamed JSON responses and rejects invalid status, type or content',async()=>{
  expect(await readJson(Response.json({ok:true}))).toEqual({ok:true});
  await expect(readJson(Response.json({value:'a'.repeat(100)}),20)).rejects.toThrow('UPSTREAM_RESPONSE_TOO_LARGE');
  for(const response of [new Response(null,{status:204}),new Response('{}'),Response.json({}, {status:500}),new Response('bad',{headers:{'Content-Type':'application/json'}})])await expect(readJson(response)).rejects.toThrow();
});
