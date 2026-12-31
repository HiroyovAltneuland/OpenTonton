import { MAX_CANDIDATE_DAYS, validateAvailability, type Availability, type EventData } from './scheduling.ts';

export type AnswerDraft = {eventId:string;revision:number;availability:Availability};
const PREFIX='#ot-draft=';
const ID=/^[a-f0-9]{32}$/;
const DATE=/^\d{4}-\d{2}-\d{2}$/;
const MAX_FRAGMENT=1200;

// Four 30-minute slots per hex digit; 12 digits represent a complete day.
// No account data, calendar titles or opaque executable content is encoded.
function mask(slots:number[]):string {
  const digits=Array<number>(12).fill(0);
  for(const s of slots) digits[Math.floor(s/4)]|=1<<(s%4);
  return digits.map(n=>n.toString(16)).join('');
}

export function encodeAnswerDraft(draft:AnswerDraft):string {
  if(!ID.test(draft.eventId)||!Number.isSafeInteger(draft.revision)||draft.revision<1)throw new Error('Invalid draft');
  const entries=Object.entries(draft.availability);
  if(!entries.length||entries.length>MAX_CANDIDATE_DAYS)throw new Error('Invalid draft days');
  const days=entries.sort(([a],[b])=>a.localeCompare(b)).map(([date,slots])=>{
    if(!DATE.test(date)||!Array.isArray(slots)||slots.length>48||slots.some(s=>!Number.isInteger(s)||s<0||s>47)||new Set(slots).size!==slots.length)throw new Error('Invalid draft slots');
    return date+'_'+mask(slots);
  });
  return PREFIX+['1',draft.eventId,String(draft.revision),...days].join('.');
}

export function decodeAnswerDraft(fragment:string):AnswerDraft|null {
  if(!fragment.startsWith(PREFIX)||fragment.length>MAX_FRAGMENT)return null;
  const [version,eventId,revisionText,...days]=fragment.slice(PREFIX.length).split('.');
  const revision=Number(revisionText);
  if(version!=='1'||!ID.test(eventId)||!/^\d+$/.test(revisionText)||!Number.isSafeInteger(revision)||revision<1||!days.length||days.length>MAX_CANDIDATE_DAYS)return null;
  const availability:Availability={};
  for(const day of days){
    const match=/^(\d{4}-\d{2}-\d{2})_([0-9a-f]{12})$/.exec(day);
    if(!match||Object.hasOwn(availability,match[1]))return null;
    const slots:number[]=[];
    for(let i=0;i<48;i++)if(parseInt(match[2][Math.floor(i/4)],16)&(1<<(i%4)))slots.push(i);
    availability[match[1]]=slots;
  }
  return {eventId,revision,availability};
}

export function validateAnswerDraft(draft:AnswerDraft,event:Pick<EventData,'id'|'revision'|'status'|'expiresAt'|'dates'>,now=Date.now()):Availability {
  if(draft.eventId!==event.id||draft.revision!==event.revision||event.status!=='open'||event.expiresAt<=now)throw new Error('Draft no longer matches this event');
  return validateAvailability(draft.availability,event.dates);
}
