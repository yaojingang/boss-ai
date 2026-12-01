/** 外部接口响应按流限制体积，避免读取无限响应占满进程内存。 */
export async function readJson(response:Response,limit=2000000):Promise<unknown>{
  if(!response.ok||!response.headers.get('content-type')?.includes('application/json')||!response.body)throw new Error('INVALID_UPSTREAM_RESPONSE');
  const reader=response.body.getReader();let size=0;const chunks:Uint8Array[]=[];
  try{
    for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>limit)throw new Error('UPSTREAM_RESPONSE_TOO_LARGE');chunks.push(value);}
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  }finally{await reader.cancel();reader.releaseLock();}
}
