import test from 'node:test';
import assert from 'node:assert/strict';
import { candidateSnapshot, eventIdFromShareUrl } from '../lib/mcp-candidates.ts';

const origin='https://opentonton.example';
const id='a'.repeat(32);
test('only the exact same-origin share URL identifies an event, without fetching it',()=>{
  assert.equal(eventIdFromShareUrl(origin+'/?event='+id,origin),id);
  for(const url of [
    'https://evil.example/?event='+id, origin+'.evil.example/?event='+id,
    'https://user:pass@opentonton.example/?event='+id, origin+'/api/events/'+id,
    origin+'/?event=demo', origin+'/?event='+id+'&event='+id,
    origin+'/?event='+id+'&other=1', origin+'/?event='+id+'#secret',
    origin+'/?event='+id+'%27', 'file:///etc/passwd', '/?event='+id,
  ])assert.equal(eventIdFromShareUrl(url,origin),null,url);
});

const row={time_zone:'Asia/Tokyo',dates:JSON.stringify([{date:'2027-01-15',slots:[0,1,18,19,46,47]},{date:'2027-01-16',slots:[0,1]}]),
  duration:60,expires_at:Date.parse('2027-01-16T15:00:00Z'),status:'open',revision:2,
  title:'INJECTION',description:'PRIVATE',password:'SECRET'};
test('group slots, preserve midnight, 30-minute resolution and omit arbitrary text',()=>{
  const data=candidateSnapshot(row);
  assert.deepEqual(Object.keys(data).sort(),['candidateDays','durationMinutes','expiresAt','revision','slotMinutes','status','timeZone']);
  const [first,second]=data.candidateDays;
  assert.deepEqual(first.windows.map(w=>[w.startSlot,w.endSlotExclusive]),[[0,2],[18,20],[46,48]]);
  assert.equal(first.windows[0].startUtc,'2027-01-14T15:00:00.000Z');
  assert.equal(first.windows[2].endUtc,second.windows[0].startUtc);
  assert.equal(first.windows[2].endUtc,'2027-01-15T15:00:00.000Z');
  assert(!/INJECTION|PRIVATE|SECRET/.test(JSON.stringify(data)));
});
test('calendar intersection uses anchored UTC and excludes touching endpoints',()=>{
  const data=candidateSnapshot({...row,time_zone:'Asia/Kathmandu',
    dates:JSON.stringify([{date:'2027-01-15',slots:[18,19,20,21]}])});
  const w=data.candidateDays[0].windows[0];
  assert.equal(w.startUtc,'2027-01-15T03:15:00.000Z');
  const busy=[['2027-01-15T03:45:00Z','2027-01-15T04:15:00Z']].map(pair=>pair.map(Date.parse));
  const free=[];
  for(let s=w.startSlot;s<w.endSlotExclusive;s++){
    const start=Date.parse(w.startUtc)+(s-w.startSlot)*1800000;
    if(!busy.some(([b,e])=>start<e&&start+1800000>b))free.push(s);
  }
  assert.deepEqual(free,[18,20,21]);
  assert(free.includes(20)&&free.includes(21)); // fits the required 60 minutes
});
test('stored anchor wins over timezone database recalculation and invalid slots fail closed',()=>{
  const anchor=Date.parse('2027-01-14T16:00:00Z');
  const data=candidateSnapshot({...row,dates:JSON.stringify([{date:'2027-01-15',startAt:anchor,slots:[0]}])});
  assert.equal(data.candidateDays[0].windows[0].startUtc,new Date(anchor).toISOString());
  assert.throws(()=>candidateSnapshot({...row,dates:JSON.stringify([{date:'2027-01-15',slots:[48]}])}));
});
