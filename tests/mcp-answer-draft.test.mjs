import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeAnswerDraft, decodeAnswerDraft, validateAnswerDraft } from '../lib/mcp-answer-draft.ts';
const eventId='a'.repeat(32);
const draft={eventId,revision:2,availability:{'2027-01-15':[0,1,18,19,46,47],'2027-01-16':[]}};
const event={id:eventId,revision:2,status:'open',expiresAt:1000,dates:[{date:'2027-01-15',slots:[0,1,18,19,46,47]},{date:'2027-01-16',slots:[1,2]}]};
test('draft link round trips midnight, explicitly unavailable and omitted dates',()=>{
  const hash=encodeAnswerDraft(draft);
  assert.deepEqual(decodeAnswerDraft(hash),draft);
  assert.deepEqual(validateAnswerDraft(decodeAnswerDraft(hash),event,0),draft.availability);
  assert(!hash.includes('password'));
  assert.equal(new URL('https://example.test/?event='+eventId+hash).hash,hash);
});
test('all 30 candidate days fit a bounded link',()=>{
  const availability=Object.fromEntries(Array.from({length:30},(_,i)=>['2027-01-'+String(i+1).padStart(2,'0'),Array.from({length:48},(_,s)=>s)]));
  const hash=encodeAnswerDraft({eventId,revision:1,availability});
  assert(hash.length<1200);assert.deepEqual(decodeAnswerDraft(hash).availability,availability);
});
test('malformed, oversized, duplicate and injected fragments are rejected',()=>{
  const hash=encodeAnswerDraft(draft);
  for(const bad of ['',hash+'a',hash+'.'+hash.split('.').at(-1),hash.replace('1.','2.'),hash.replace(eventId,'<script>'),hash+'x'.repeat(1200)])assert.equal(decodeAnswerDraft(bad),null,bad);
  assert.throws(()=>encodeAnswerDraft({...draft,availability:{'2027-01-15':[48]}}));
});
test('server or browser rejects a stale, expired, closed, different event or noncandidate slot',()=>{
  for(const changed of [{...event,id:'b'.repeat(32)},{...event,revision:3},{...event,status:'closed'},{...event,expiresAt:0},{...event,dates:[{date:'2027-01-15',slots:[0]}]}])assert.throws(()=>validateAnswerDraft(draft,changed,0));
});
