const id=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const count=v=>Number.isSafeInteger(v)&&v>=0;
const day=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v);
function check(valid){if(!valid)throw new Error('Could not verify the campaign results.');}
const figures={events:['people','registrations'],memberships:['people','memberships'],volunteerHours:['people','minutes'],consentWithdrawn:['people']};

function figure(value,keys){
 if(value?.status==='unavailable')return check(Object.keys(value).length===1);
 check(value?.status==='available'&&keys.every(key=>count(value[key])));
}
function verify(campaign,days,data){
 check(data.campaignId===campaign.campaignId&&data.version===campaign.version);
 if(data.basis===null)return data;
 check(data.basis==='test_run'&&data.sent===0&&data.days===days&&day(data.startDay)&&day(data.endDay));
 check(data.recipientCount===campaign.recipientCount);
 for(const [key,keys] of Object.entries(figures))figure(data[key],keys);
 figure(data.gifts,['people']);
 if(data.gifts.status==='available'){
  const {totals}=data.gifts;
  check(Array.isArray(totals)&&new Set(totals.map(row=>row.currency)).size===totals.length);
  for(const row of totals)check(/^[A-Z]{3}$/.test(row.currency)&&row.scale===2&&[row.gifts,row.cashMinor,row.inKindMinor].every(count));
 }
 return data;
}

export function createResultsApi(client){
 return {
  async results(campaign,days,signal){
   check(id(campaign.campaignId)&&count(campaign.version));
   const data=await client.request('/marketing/campaigns/'+campaign.campaignId+'/results?version='+campaign.version+'&days='+days,{signal});
   return verify(campaign,days,data);
  }
 };
}
