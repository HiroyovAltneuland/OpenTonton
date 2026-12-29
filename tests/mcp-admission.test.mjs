import test from 'node:test';
import assert from 'node:assert/strict';
import { handleMcp } from '../lib/mcp.ts';

const request=()=>new Request('https://example.test/mcp',{method:'POST',body:'{}',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'}});
test('MCP reads share the API read budget and fail closed',async()=>{
  assert.equal((await handleMcp(request(),{})).status,503);
  const keys=[];
  const pass={limit:async({key})=>{keys.push(key);return {success:true}}};
  const blocked={limit:async({key})=>{keys.push(key);return {success:false}}};
  const db={prepare(){assert.fail('DB access denied before any query');}};
  const env={DB:db,API_READ_LIMIT:pass,GLOBAL_READ_LIMIT:blocked,CREATE_LIMIT:pass};
  const denied=await handleMcp(request(),env);
  assert.equal(denied.status,429);
  assert.match(keys[0],/^[a-f0-9]{64}$/);assert.equal(keys[1],'all-read');
  assert(denied.headers.get('retry-after'));
});
