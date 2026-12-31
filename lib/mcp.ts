import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { admitRateLimit } from './edge-security.ts';
import { encodeAnswerDraft, validateAnswerDraft } from './mcp-answer-draft.ts';
import { candidateSnapshot, eventIdFromShareUrl, type CandidateRow } from './mcp-candidates.ts';

const fail=(message:string,status:number)=>Response.json({error:message},{status,headers:{'Cache-Control':'no-store'}});
const toolError=(message:string)=>({isError:true,content:[{type:'text' as const,text:message}]});

export async function handleMcp(request:Request,env:Cloudflare.Env):Promise<Response> {
  const url=new URL(request.url);
  // No browser cross-origin access. Native remote clients omit Origin.
  const origin=request.headers.get('origin');
  if(origin!==null&&origin!==url.origin)return fail('Origin not allowed.',403);
  if(request.method!=='POST')return new Response(null,{status:405,headers:{Allow:'POST','Cache-Control':'no-store'}});
  if(url.search)return fail('Use the /mcp endpoint without query parameters.',400);
  // Refuse compressed bodies and enforce the same actual-body limit in the SDK.
  if(request.headers.has('content-encoding')&&request.headers.get('content-encoding')!=='identity')return fail('Unsupported content encoding.',415);
  const denied=await admitRateLimit(request,env,true);
  if(denied)return denied;
  if(!env.DB)return fail('Service unavailable.',503);
  const db=env.DB;
  let queried=false; // Even a legacy batch cannot amplify one admission into multiple DB reads.
  const handler=createMcpHandler(()=>{
    const server=new McpServer({name:'OpenTonton',version:'0.1.0'});
    server.registerTool('get_event_candidates',{
      title:'Get OpenTonton candidate times',
      description:'Read owner-defined candidate dates and time windows from one OpenTonton share URL. Does not read calendar or participant answers. Compare each individual 30-minute slot against your calendar using UTC instants; end times are exclusive. Respect the event status and duration. Does not submit an answer.',
      inputSchema:z.strictObject({eventUrl:z.string().max(512).describe('Full OpenTonton event share URL, not credentials or the demo page.')}),
      annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
    },async({eventUrl})=>{
      const id=eventIdFromShareUrl(eventUrl,url.origin);
      if(!id)return toolError('Provide a valid OpenTonton event share URL on this server.');
      if(queried)return toolError('Only one event can be read per request.');
      queried=true;
      try {
        const row=await db.prepare('SELECT time_zone, dates, duration, expires_at, status, revision FROM events WHERE id=? AND expires_at>?')
          .bind(id,Date.now()).first<CandidateRow>();
        if(!row||row.expires_at<=Date.now())return toolError('Event not found or expired.');
        const result=candidateSnapshot(row);
        return {structuredContent:result,content:[{type:'text',text:JSON.stringify(result)}]};
      } catch {
        // Do not echo the URL, database errors, or user fields to the client/logs.
        return toolError('Unable to read candidate times. Please try again later.');
      }
    });
    server.registerTool('prepare_event_answer',{
      title:'Prepare an OpenTonton response for human confirmation',
      description:'Prepare a browser link with selected candidate slots, using the revision from get_event_candidates. Use date and slot indices from that event, not local calendar dates. An empty slots array means unavailable for that date; an omitted date is unanswered. Does not create an account, log in, or save a response. Ask the participant to review the link and explicitly register or save their answer in OpenTonton. Never send calendar details, names, passwords or credentials.',
      inputSchema:z.strictObject({
        eventUrl:z.string().max(512),
        revision:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        availability:z.array(z.strictObject({date:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),slots:z.array(z.number().int().min(0).max(47)).max(48)})).min(1).max(30),
      }),
      annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
    },async({eventUrl,revision,availability})=>{
      const id=eventIdFromShareUrl(eventUrl,url.origin);
      if(!id)return toolError('Provide a valid OpenTonton event share URL on this server.');
      if(queried)return toolError('Only one event can be read per request.');
      queried=true;
      try {
        const row=await db.prepare('SELECT time_zone, dates, duration, expires_at, status, revision FROM events WHERE id=? AND expires_at>?')
          .bind(id,Date.now()).first<CandidateRow>();
        if(!row||row.expires_at<=Date.now())return toolError('Event not found or expired.');
        if(row.status!=='open'||row.revision!==revision)return toolError('Event changed or is no longer accepting responses. Read the candidates again.');
        if(new Set(availability.map(day=>day.date)).size!==availability.length||
           availability.some(day=>new Set(day.slots).size!==day.slots.length))return toolError('Duplicate dates or slots are not allowed.');
        const draft={eventId:id,revision,availability:Object.fromEntries(availability.map(day=>[day.date,day.slots]))};
        // Validate the stored candidate data as well as the untrusted proposal.
        candidateSnapshot(row);
        let fragment:string;
        try {
          validateAnswerDraft(draft,{id,revision:row.revision,status:row.status,expiresAt:row.expires_at,dates:JSON.parse(row.dates)});
          fragment=encodeAnswerDraft(draft);
        } catch { return toolError('The proposed slots do not match the current candidates.'); }
        const confirmationUrl=new URL('/?event='+id,url.origin);
        confirmationUrl.hash=fragment;
        const result={confirmationUrl:confirmationUrl.toString(),saved:false,selectedSlotCount:availability.reduce((sum,day)=>sum+day.slots.length,0)};
        return {structuredContent:result,content:[{type:'text',text:JSON.stringify(result)}]};
      } catch { return toolError('Unable to prepare the response. Please try again later.'); }
    });
    return server;
  },{maxRequestBodySize:64000,maxSubscriptions:0,logger:{}});
  try {
    const response=await handler.fetch(request);
    const headers=new Headers(response.headers);
    headers.set('Cache-Control','no-store');
    return new Response(response.body,{status:response.status,statusText:response.statusText,headers});
  } catch {
    return fail('Service unavailable.',503);
  }
}
