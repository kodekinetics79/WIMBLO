const id=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const whole=value=>Number.isSafeInteger(value)&&value>=0;
const positive=value=>Number.isSafeInteger(value)&&value>0;
const day=value=>typeof value==='string'&&/^\d{4}-\d\d-\d\d$/.test(value);
const code=value=>typeof value==='string'&&/^[A-Z]{3}$/.test(value);
function check(ok,message='Could not verify the gifts for this event.'){if(!ok)throw new Error(message);}
const base=({eventId})=>{check(id(eventId));return '/events/'+eventId+'/gifts';};
const gift=row=>id(row?.giftId)&&day(row.giftDate)&&positive(row.amountCents)&&code(row.currency)&&typeof row.giftType==='string';

// Gift amounts are exact hundredths; no rounding through a decimal number.
export function amount(currency,cents){const digits=String(cents).padStart(3,'0');return currency+' '+digits.slice(0,-2)+'.'+digits.slice(-2);}

export function linkCommand(event,chosen){
 check(chosen&&id(chosen.giftId)&&positive(chosen.version),'Choose a gift.');
 return {path:base(event),giftId:chosen.giftId,linked:true,body:{requestId:crypto.randomUUID(),giftId:chosen.giftId,giftVersion:chosen.version}};
}
export function unlinkCommand(event,linked,reason){
 const text=String(reason??'').trim();
 check([...text].length>=3&&[...text].length<=500&&!/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(text),
  'Enter 3 to 500 characters on one line for the reason.');
 return {path:base(event)+'/'+linked.giftId+'/unlink',giftId:linked.giftId,linked:false,
  body:{requestId:crypto.randomUUID(),expectedVersion:linked.linkVersion,reason:text}};
}

export function createEventGiftsApi(client){
 return {
  async list(event,page=1,signal){
   const data=await client.request(base(event)+'?page='+page,{signal});
   const {totals,gifts}=data;
   check(Array.isArray(totals)&&totals.every(t=>code(t.currency)&&whole(t.cashCents)&&whole(t.inKindCents)&&positive(t.count)));
   check(Array.isArray(gifts)&&gifts.length<=25&&typeof data.hasMore==='boolean'&&data.page===page);
   check(gifts.every(row=>gift(row)&&positive(row.linkVersion)&&typeof row.counted==='boolean'&&typeof row.displayName==='string'&&
    ['posted','voided','refunded'].includes(row.status)));
   return data;
  },
  async parties(search,signal){
   const needle=String(search??'').trim();
   check(needle&&needle.length<=100,'Enter up to 100 characters.');
   const {parties}=await client.request('/crm/parties?'+new URLSearchParams({search:needle,limit:'8',offset:'0',excludeMerged:'true'}),{signal});
   check(Array.isArray(parties)&&parties.length<=8);
   return parties.filter(p=>id(p.partyId)&&typeof p.displayName==='string');
  },
  async eligible(event,partyId,offset,signal){
   check(id(partyId)&&whole(offset));
   const page=await client.request(base(event)+'/eligible?partyId='+partyId+'&offset='+offset,{signal});
   const {gifts,nextOffset}=page;
   check(Array.isArray(gifts)&&gifts.length<=50&&gifts.every(row=>gift(row)&&positive(row.version)));
   check(nextOffset===null||gifts.length===50&&nextOffset===offset+50);
   return page;
  },
  async save({path,giftId,linked,body},signal){
   const saved=await client.request(path,{method:'POST',body,signal});
   check(saved.requestId===body.requestId&&saved.giftId===giftId&&saved.linked===linked&&positive(saved.version));
   return saved;
  }
 };
}
