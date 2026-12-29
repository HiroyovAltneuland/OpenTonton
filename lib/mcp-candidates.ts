import { canonicalTimeZone, slotInstant } from './time-zone.ts';
import { MAX_CANDIDATE_DAYS, type Day } from './scheduling.ts';

export function eventIdFromShareUrl(value:string, origin:string):string|null {
  if(value.length>512)return null;
  try {
    const url=new URL(value);
    if(url.origin!==origin||url.username||url.password||url.hash||url.pathname!=='/'||
      [...url.searchParams.keys()].length!==1)return null;
    const id=url.searchParams.get('event');
    return id&&/^[a-f0-9]{32}$/.test(id)?id:null;
  } catch { return null; }
}

export type CandidateRow = {
  time_zone:string|null; dates:string; duration:number; expires_at:number;
  status:'open'|'closed'|'confirmed'; revision:number;
};

// Only the owner-defined candidate slots are returned, never member data or
// arbitrary user-supplied text. Ends are exclusive, with UTC instants anchored
// to the original event day (including 24:00 at the next day's midnight).
export function candidateSnapshot(row:CandidateRow) {
  const timeZone=canonicalTimeZone(row.time_zone||'Asia/Tokyo');
  const dates:Day[]=JSON.parse(row.dates);
  if(!Array.isArray(dates)||!dates.length||dates.length>MAX_CANDIDATE_DAYS||
     ![30,60,90,120].includes(row.duration)||
     !['open','closed','confirmed'].includes(row.status)||
     !Number.isSafeInteger(row.revision)||!Number.isSafeInteger(row.expires_at))throw new Error('Invalid event');
  return {
    timeZone, durationMinutes:row.duration, slotMinutes:30,
    expiresAt:new Date(row.expires_at).toISOString(), status:row.status, revision:row.revision,
    candidateDays:dates.map(day=>{
      if(!/^\d{4}-\d{2}-\d{2}$/.test(day.date)||!Array.isArray(day.slots)||
        day.slots.length>48||day.slots.some(n=>!Number.isInteger(n)||n<0||n>47))throw new Error('Invalid candidate day');
      const windows:{startSlot:number;endSlotExclusive:number;startUtc:string;endUtc:string}[]=[];
      const slots=[...new Set(day.slots)].sort((a,b)=>a-b);
      let i=0;
      while(i<slots.length){
        const start=slots[i++];let end=start+1;
        while(i<slots.length&&slots[i]===end){end++;i++;}
        windows.push({startSlot:start,endSlotExclusive:end,
          startUtc:new Date(slotInstant(day,start,timeZone)).toISOString(),
          endUtc:new Date(slotInstant(day,end,timeZone)).toISOString()});
      }
      return {date:day.date,windows};
    }),
  };
}
