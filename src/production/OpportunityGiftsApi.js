const id=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const whole=value=>Number.isSafeInteger(value)&&value>=0;
const positive=value=>Number.isSafeInteger(value)&&value>0;
const day=value=>typeof value==='string'&&/^\d{4}-\d\d-\d\d$/.test(value);
const code=value=>typeof value==='string'&&/^[A-Z]{3}$/.test(value);
function check(ok,message='Could not verify the gifts and pledges.'){if(!ok)throw new Error(message);}
const base=opportunityId=>{check(id(opportunityId));return '/crm/opportunities/'+opportunityId+'/gifts';};
const money=row=>positive(row?.amountCents)&&code(row.currency);

export function linkCommand(opportunityId,chosen){
 check(chosen&&id(chosen.recordId)&&positive(chosen.version),'Choose a gift or pledge.');
 return {path:base(opportunityId),recordId:chosen.recordId,linked:true,
  body:{requestId:crypto.randomUUID(),kind:chosen.kind,recordId:chosen.recordId,recordVersion:chosen.version}};
}
export function unlinkCommand(opportunityId,record,reason){
 const text=String(reason??'').trim();
 check([...text].length>=3&&[...text].length<=500&&!/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(text),
  'Enter 3 to 500 characters on one line for the reason.');
 return {path:base(opportunityId)+'/'+record.recordId+'/unlink',recordId:record.recordId,linked:false,
  body:{requestId:crypto.randomUUID(),expectedVersion:record.linkVersion,reason:text}};
}

export function createOpportunityGiftsApi(client){
 return {
  async list(opportunityId,signal){
   const data=await client.request(base(opportunityId),{signal});
   check(code(data.currency)&&typeof data.linkable==='boolean'&&[data.askedCents,data.receivedCents,data.pledgedCents].every(whole));
   const linked=row=>id(row.recordId)&&positive(row.linkVersion)&&money(row)&&typeof row.counted==='boolean';
   check(Array.isArray(data.gifts)&&data.gifts.every(row=>linked(row)&&day(row.giftDate)));
   check(Array.isArray(data.pledges)&&data.pledges.every(row=>linked(row)&&typeof row.name==='string'&&whole(row.receivedCents)&&whole(row.toComeCents)&&whole(row.elsewhereCents)));
   return data;
  },
  async eligible(opportunityId,offset,signal){
   const page=await client.request(base(opportunityId)+'/eligible?offset='+offset,{signal});
   const {gifts,pledges,nextOffset}=page;
   check(Array.isArray(gifts)&&gifts.every(row=>id(row.giftId)&&positive(row.version)&&money(row)&&day(row.giftDate)));
   check(Array.isArray(pledges)&&pledges.every(row=>id(row.pledgeId)&&positive(row.version)&&money(row)&&typeof row.name==='string'&&day(row.startDate)));
   check(nextOffset===null||nextOffset===offset+50);
   return page;
  },
  async save({path,recordId,linked,body},signal){
   const saved=await client.request(path,{method:'POST',body,signal});
   check(saved.requestId===body.requestId&&saved.recordId===recordId&&saved.linked===linked&&positive(saved.version));
   return saved;
  }
 };
}
