import {createRequire} from 'node:module';
import {readFileSync,readdirSync} from 'node:fs';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';
import { preparePasswordBody, stretchPassword, PASSWORD_SCHEME } from '../lib/password-client.ts';
import { RATE_LIMIT_BINDINGS } from '../lib/edge-rate-config.mjs';
import { pbkdf2Sync } from 'node:crypto';
const require=createRequire(import.meta.url);
const {Miniflare,convertV4MiniflareOptions}=await import(require.resolve('miniflare',{paths:[require.resolve('wrangler')]}));
const mf=new Miniflare(convertV4MiniflareOptions({
 name:'integration',
 modules:[{type:'ESModule',path:resolve('dist/server/auth-test-entry.js'),contents:"import worker from './index.js'; crypto.subtle.deriveBits=async()=>{throw new Error('PBKDF2 must run on the client, never in a Worker');}; export default worker;"},
 {type:'ESModule',path:resolve('dist/server/index.js')},
 ...readdirSync('dist/server',{recursive:true}).filter(p=>p.endsWith('.js')&&p!=='index.js').map(p=>({type:'ESModule',path:resolve('dist/server',p)}))],
 modulesRoot:resolve('dist/server'),compatibilityDate:'2026-05-15',compatibilityFlags:['nodejs_compat'],d1Databases:['DB'],
 ratelimits:Object.fromEntries(RATE_LIMIT_BINDINGS.map(({name,namespace_id,simple})=>[name,{namespace_id,simple:{...simple,limit:name==='CREATE_LIMIT'?10:10000}}])),
}));
try {
 const database=await mf.getD1Database('DB');
 for(const migration of readdirSync('drizzle').filter(p=>p.endsWith('.sql')).sort())for(const statement of readFileSync('drizzle/'+migration,'utf8').split('--> statement-breakpoint').map(s=>s.trim()).filter(Boolean))await database.prepare(statement).run();
 const base='http://localhost';
 let ownerCookie='',participantCookie='';
 async function callRaw(path,method='GET',body,cookie='',origin=base,address='192.0.2.10'){const r=await mf.dispatchFetch(base+'/api/events'+path,{method,headers:{'Content-Type':'application/json',Origin:origin,'CF-Connecting-IP':address,...(cookie?{Cookie:cookie}:{})},body:body===undefined?undefined:JSON.stringify(body)});const text=await r.text();let data;try{data=JSON.parse(text);}catch{throw Error(`Unexpected response ${r.status}: ${text.slice(0,200)}`);}return {status:r.status,data,retryAfter:r.headers.get('retry-after'),cookie:r.headers.get('set-cookie')?.split(';')[0]};}
 const preparedBodies=[];
 async function call(path,method='GET',body,cookie='',origin=base,address='192.0.2.10'){
   const prepared=origin===base?await preparePasswordBody(path,method,body,async (p,m,b)=>{
     const result=await callRaw(p,m,b,cookie,origin,address);
     if(result.status>=400)throw new Error(result.data.error);
     return result.data;
   }):body;
   preparedBodies.push(prepared);
   return callRaw(path,method,prepared,cookie,origin,address);
 }
 const day=new Date(Date.now()+9*3600000+86400000).toISOString().slice(0,10);
 const payload={title:'Test-only event',description:'Synthetic test content',nickname:'test-owner',password:'test-only-opentonton-5829',duration:60,dates:[{date:day,slots:[18,19,20,21]}],agreed:true};
 const created=await call('','POST',payload);assert.equal(created.status,201,JSON.stringify(created));const id=created.data.id;ownerCookie=created.cookie;assert(created.data.recovery);console.log('PASS create event with hashed password');
 // Read-only MCP uses the same real Worker and D1 fixture, with no session.
 const toolName='get_event_candidates';
 async function mcp(method,params={},modern=false,extraHeaders={}){
   const headers={'Content-Type':'application/json',Accept:'application/json, text/event-stream',...extraHeaders};
   if(modern){
     headers['Mcp-Method']=method;
     headers['MCP-Protocol-Version']='2026-07-28';
     if(method==='tools/call')headers['Mcp-Name']=params.name;
     params={...params,_meta:{'io.modelcontextprotocol/protocolVersion':'2026-07-28','io.modelcontextprotocol/clientCapabilities':{}}};
   }
   const r=await mf.dispatchFetch(base+'/mcp',{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
   const body=await r.text();
   const jsonText=r.headers.get('content-type')?.includes('text/event-stream')?body.split('\n').find(line=>line.startsWith('data: '))?.slice(6):body;
   return {status:r.status,data:jsonText?JSON.parse(jsonText):null,cache:r.headers.get('cache-control'),cookie:r.headers.get('set-cookie')};
 }
 const args={name:toolName,arguments:{eventUrl:base+'/?event='+id}};
 const beforeMcp=await database.prepare('SELECT * FROM events WHERE id=?').bind(id).first();
 const beforeMembers=(await database.prepare('SELECT * FROM members WHERE event_id=?').bind(id).all()).results;
 const init=await mcp('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'integration',version:'1.0'}});
 assert.equal(init.status,200,JSON.stringify(init));assert.equal(init.data.result.serverInfo.name,'OpenTonton');
 const discovery=await mcp('server/discover',{},true);assert.equal(discovery.status,200,JSON.stringify(discovery));assert(discovery.data.result);
 for(const modern of [false,true]){
   const listed=await mcp('tools/list',{},modern);
   assert.equal(listed.status,200,JSON.stringify(listed));assert.deepEqual(listed.data.result.tools.map(t=>t.name),[toolName,'prepare_event_answer']);
   assert.equal(listed.data.result.tools[0].annotations.readOnlyHint,true);
   const found=await mcp('tools/call',args,modern);
   assert.equal(found.status,200,JSON.stringify(found));assert.equal(found.cache,'no-store');assert.equal(found.cookie,null);
   const result=found.data.result.structuredContent;
   assert.equal(result.durationMinutes,60);
   assert.deepEqual(result.candidateDays[0].windows.map(w=>[w.startSlot,w.endSlotExclusive]),[[18,22]]);
   assert(!JSON.stringify(found).includes(payload.title));assert(!JSON.stringify(found).includes(payload.nickname));
   assert(!JSON.stringify(found).includes(payload.password));
   const missing=await mcp('tools/call',{name:toolName,arguments:{eventUrl:base+'/?event='+'0'.repeat(32)}},modern);
   assert.equal(missing.data.result.isError,true);
   const external=await mcp('tools/call',{name:toolName,arguments:{eventUrl:'https://evil.example/?event='+id}},modern);
   assert.equal(external.data.result.isError,true);
   const proposal={eventUrl:base+'/?event='+id,revision:result.revision,availability:[{date:day,slots:[18,21]}]};
   const draft=await mcp('tools/call',{name:'prepare_event_answer',arguments:proposal},modern);
   assert.equal(draft.status,200,JSON.stringify(draft));assert.equal(draft.data.result.structuredContent?.saved,false,JSON.stringify(draft));
   const link=new URL(draft.data.result.structuredContent.confirmationUrl);
   assert.equal(link.origin,base);assert.equal(link.searchParams.get('event'),id);
   assert.match(link.hash,/^#ot-draft=1\./);assert.equal(draft.cookie,null);
   for(const bad of [{...proposal,revision:result.revision+1},{...proposal,availability:[{date:day,slots:[47]}]},{...proposal,availability:[{date:day,slots:[18,18]}]}]){
     const rejected=await mcp('tools/call',{name:'prepare_event_answer',arguments:bad},modern);assert.equal(rejected.data.result.isError,true,JSON.stringify(rejected));
   }
   const write=await mcp('tools/call',{name:'submit_answer',arguments:{}},modern);
   assert(write.data.error||write.data.result?.isError);
 }
 assert.deepEqual(await database.prepare('SELECT * FROM events WHERE id=?').bind(id).first(),beforeMcp);
 assert.deepEqual((await database.prepare('SELECT * FROM members WHERE event_id=?').bind(id).all()).results,beforeMembers);
 assert.equal((await mcp('tools/list',{},false,{Origin:'https://evil.example'})).status,403);
 assert.equal((await mf.dispatchFetch(base+'/mcp')).status,405);
 const large=await mf.dispatchFetch(base+'/mcp',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:' '.repeat(64001)});
 assert.equal(large.status,413);
 console.log('PASS legacy and current MCP candidate reads, privacy, origin, body limit and no writes');
 const sentProof=preparedBodies.at(-1).password;
 assert.equal(sentProof.scheme,PASSWORD_SCHEME);
 assert.equal(sentProof.verifier,pbkdf2Sync(payload.password,`OpenTonton credential v1:${sentProof.salt}`,600000,32,'sha256').toString('hex'));
 const stored=(await database.prepare('SELECT password FROM members WHERE event_id=?').bind(id).first()).password;
 assert(stored.startsWith(PASSWORD_SCHEME+'$600000$'));
 assert(!stored.includes(payload.password));assert(!stored.includes(sentProof.verifier));
 const params=await callRaw('/'+id+'/credentials','POST',{nickname:payload.nickname});
 assert.deepEqual(Object.keys(params.data).sort(),['salt','scheme']);assert.equal(params.data.salt,sentProof.salt);
 const unknown=await callRaw('/'+id+'/credentials','POST',{nickname:'missing-user'});
 assert.equal(unknown.status,200);assert.deepEqual(Object.keys(unknown.data).sort(),['salt','scheme']);
 assert.equal((await call('/'+id+'/login','POST',{nickname:'missing-user',password:payload.password})).status,401);
 assert.equal((await callRaw('/'+id+'/login','POST',{nickname:payload.nickname,password:{...sentProof,verifier:stored.split('$')[4]}})).status,401);
 assert.equal((await call('/'+id+'/login','POST',{nickname:payload.nickname,password:payload.password})).status,200);
 assert.equal((await callRaw('','POST',payload)).status,409);
 assert.equal((await callRaw('','POST',{...payload,password:{...sentProof,salt:'bad'}})).status,400);
 await assert.rejects(stretchPassword('short'),/10〜128/);
 const renamed='renamed-owner',newPassword='test-only-updated-owner-8520';
 const changed=await call('/'+id+'/profile','PATCH',{nickname:renamed,currentPassword:payload.password,password:newPassword},ownerCookie);
 assert.equal(changed.status,200);assert.equal((await call('/'+id,'GET',undefined,ownerCookie)).data.me,null);ownerCookie=changed.cookie;
 assert.equal((await call('/'+id+'/login','POST',{nickname:renamed,password:payload.password})).status,401);
 assert.equal((await call('/'+id+'/login','POST',{nickname:renamed,password:newPassword})).status,200);
 const nameOnly=await call('/'+id+'/profile','PATCH',{nickname:payload.nickname,currentPassword:newPassword,password:''},ownerCookie);
 assert.equal(nameOnly.status,200);ownerCookie=nameOnly.cookie;
 console.log('PASS 600k client KDF, salted server digest, parameter privacy, malformed/old clients, rename and password change');
 const initial=await call('/'+id);assert.equal(initial.data.me,null);assert.equal(initial.data.members.length,1);assert(!JSON.stringify(initial.data).includes('recovery'));assert(!JSON.stringify(initial.data).includes('password'));assert.equal((await call('/'+id,'GET',undefined,ownerCookie)).data.me.role,'owner');console.log('PASS public payload omits secrets and session identifies owner');
 assert.equal((await call('/'+id,'PATCH',{title:'bad'},'',base)).status,401);assert.equal((await call('/'+id+'/login','POST',{nickname:'test-owner',password:'incorrect-password'})).status,401);assert.equal((await call('/'+id+'/login','POST',payload,'','https://evil.example')).status,403);console.log('PASS wrong password, unauthorized edit and cross-origin write rejected');
 const joined=await call('/'+id+'/join','POST',{nickname:'test-participant',password:'test-only-participant-6381',availability:{[day]:[18,19]},revision:1,agreed:true});assert.equal(joined.status,201,JSON.stringify(joined));participantCookie=joined.cookie;console.log('PASS participant registration');
 const participant=await call('/'+id,'GET',undefined,participantCookie);const pid=participant.data.me.id;
 assert.equal((await call('/'+id+'/answer','PATCH',{availability:{[day]:[22]},version:1,revision:1},participantCookie)).status,400);
 assert.equal((await call('/'+id+'/answer','PATCH',{availability:{[day]:[20,21]},version:1,revision:1},participantCookie)).status,200);
 assert.equal((await call('/'+id+'/answer','PATCH',{availability:{[day]:[18]},version:1,revision:1},participantCookie)).status,409);
 console.log('PASS outside slots rejected, own answer saved, stale write rejected');
 assert.equal((await call('/'+id,'PATCH',{title:'unauthorized',description:'',status:'closed',revision:1},participantCookie)).status,403);
 assert.equal((await call('/'+id,'PATCH',{title:payload.title,description:'',status:'confirmed',confirmed:day+'@18',revision:1},ownerCookie)).status,200);
 assert.equal((await call('/'+id+'/answer','PATCH',{availability:{[day]:[18]},version:2,revision:2},participantCookie)).status,409);console.log('PASS owner confirmation closes participant writes');
 const recovered=await call('/'+id+'/recover','POST',{nickname:'test-participant',password:'test-only-new-password-7438',recovery:joined.data.recovery});assert.equal(recovered.status,200);assert(recovered.data.recovery);assert.equal((await call('/'+id,'GET',undefined,participantCookie)).data.me,null);console.log('PASS recovery rotates code and invalidates old sessions');
 assert.equal((await call('/'+id+'/login','POST',{nickname:'test-participant',password:'test-only-participant-6381'})).status,401);
 assert.equal((await call('/'+id+'/login','POST',{nickname:'test-participant',password:'test-only-new-password-7438'})).status,200);
 // Existing legacy rows are preserved and can be upgraded with their recovery
 // code. Never accept a leaked old DB digest as a login proof.
 await database.prepare('UPDATE members SET password=? WHERE id=?').bind('pbkdf2-sha256$600000$'+'a'.repeat(32)+'$'+'b'.repeat(64),pid).run();
 await assert.rejects(call('/'+id+'/login','POST',{nickname:'test-participant',password:'test-only-new-password-7438'}),/復旧コード/);
 const migrated=await call('/'+id+'/recover','POST',{nickname:'test-participant',password:'test-only-migrated-9561',recovery:recovered.data.recovery});
 assert.equal(migrated.status,200);assert.equal((await call('/'+id+'/login','POST',{nickname:'test-participant',password:'test-only-migrated-9561'})).status,200);
 console.log('PASS recovered passwords verify, old passwords fail, legacy recovery upgrades without server PBKDF2');
 // Force expiry only in this isolated test database.
 await database.prepare('UPDATE events SET expires_at=? WHERE id=?').bind(Date.now()-1000,id).run();
 const expiredMcp=await mcp('tools/call',args,true);assert.equal(expiredMcp.data.result.isError,true);
 assert(await database.prepare('SELECT id FROM events WHERE id=?').bind(id).first()); // MCP read never runs cleanup
 const expired=await call('/'+id);assert([404,410].includes(expired.status));assert.equal((await database.prepare('SELECT COUNT(*) AS n FROM members WHERE event_id=?').bind(id).first()).n,0);assert.equal((await database.prepare('SELECT COUNT(*) AS n FROM sessions').first()).n,0);console.log('PASS expiry blocks reads and cascades removal of answers and credentials');
 const raw=await database.prepare('SELECT COUNT(*) AS n FROM events').first();assert.equal(raw.n,0);
 // Leave enough of the fixed minute window for the burst and concurrency checks.
 const minuteRemaining=60000-Date.now()%60000;
 if(minuteRemaining<5000)await new Promise(resolve=>setTimeout(resolve,minuteRemaining+50));
 const digest=async text=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)))).map(n=>n.toString(16).padStart(2,'0')).join('');
 const quotaKey=address=>digest(`create-success:${address}:${Math.floor(Date.now()/3600000)}`);
 const burstIP='192.0.2.20';
 for(let n=0;n<10;n++)assert.equal((await call('','POST',{...payload,agreed:false},'',base,burstIP)).status,400);
 const burst=await call('','POST',payload,'',base,burstIP);
 assert.equal(burst.status,429);assert.match(burst.data.error,/1分間/);assert(Number(burst.retryAfter)>0&&Number(burst.retryAfter)<=60);
 assert.equal(await database.prepare('SELECT count FROM rate_limits WHERE key=?').bind(await quotaKey(burstIP)).first(),null);
 console.log('PASS ten attempts per minute; invalid inputs consume no successful-create quota');
 const failureIP='192.0.2.30';
 await database.prepare("CREATE TRIGGER fail_create_session BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'synthetic session failure'); END").run();
 for(let n=0;n<3;n++)assert.equal((await call('','POST',payload,'',base,failureIP)).status,500);
 assert.equal((await database.prepare('SELECT COUNT(*) AS n FROM events').first()).n,0);
 assert.equal((await database.prepare('SELECT COUNT(*) AS n FROM members').first()).n,0);
 assert.equal((await database.prepare('SELECT COUNT(*) AS n FROM sessions').first()).n,0);
 assert.equal(await database.prepare('SELECT count FROM rate_limits WHERE key=?').bind(await quotaKey(failureIP)).first(),null);
 await database.prepare('DROP TRIGGER fail_create_session').run();
 const retried=await call('','POST',payload,'',base,failureIP);assert.equal(retried.status,201,JSON.stringify(retried));
 assert.equal((await database.prepare('SELECT count FROM rate_limits WHERE key=?').bind(await quotaKey(failureIP)).first()).count,1);
 assert.equal((await call('/'+retried.data.id,'GET',undefined,retried.cookie)).data.me.role,'owner');
 console.log('PASS internal errors roll back event, owner, session and quota; successful retry counts once');
 const concurrentIP='192.0.2.40';const concurrentKey=await quotaKey(concurrentIP);
 await database.prepare('INSERT INTO rate_limits(key,count,expires_at) VALUES(?,19,?)').bind(concurrentKey,(Math.floor(Date.now()/3600000)+1)*3600000).run();
 const race=await Promise.all([call('','POST',payload,'',base,concurrentIP),call('','POST',payload,'',base,concurrentIP)]);
 assert.deepEqual(race.map(r=>r.status).sort(),[201,429]);
 const blocked=race.find(r=>r.status===429);assert.match(blocked.data.error,/20件/);assert(Number(blocked.retryAfter)>0&&Number(blocked.retryAfter)<=3600);
 assert.equal((await database.prepare('SELECT count FROM rate_limits WHERE key=?').bind(concurrentKey).first()).count,20);
 assert.equal((await database.prepare('SELECT COUNT(*) AS n FROM events').first()).n,2);
 assert.equal((await database.prepare('SELECT COUNT(*) AS n FROM members').first()).n,2);
 assert.equal((await database.prepare('SELECT COUNT(*) AS n FROM sessions').first()).n,2);
 assert.equal((await call('','POST',payload,'',base,concurrentIP)).status,429);
 console.log('PASS concurrent creates enforce twenty successes per hour with no partial records');
 // Isolated DB only: expire both windows to verify cleanup releases quota.
 await database.prepare('UPDATE rate_limits SET expires_at=?').bind(Date.now()-1000).run();
 assert.equal((await call('','POST',payload,'',base,concurrentIP)).status,201);
 const keys=await database.prepare('SELECT key FROM rate_limits').all();assert(keys.results.every(r=>/^[a-f0-9]{64}$/.test(r.key)));
 console.log('PASS expired quotas are cleaned up; raw IP addresses are not stored');
 assert.equal((await call('/'+retried.data.id,'DELETE',{password:'incorrect-password'},retried.cookie)).status,401);
 assert.equal((await call('/'+retried.data.id,'DELETE',{password:payload.password},retried.cookie)).status,200);
 console.log('PASS password-confirmed event deletion uses client stretching');
 console.log('All integration checks passed with Worker PBKDF2 disabled.');
} finally { await mf.dispose(); }
