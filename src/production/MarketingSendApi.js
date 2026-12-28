import {mayManage} from './MarketingApi.js';

const id=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const count=n=>Number.isSafeInteger(n)&&n>=0;
const text=v=>typeof v==='string'&&Boolean(v.trim());
function check(ok,message='Could not verify the campaign send.'){if(!ok)throw new Error(message);}

// Why someone gets no email, for the audience preview and for the campaign.
export const SKIP_REASONS=Object.freeze({
 no_email:'No email address',held:'Do not contact',inactive:'Inactive or invalid address',suppressed:'Address blocked in Marketing',
 withdrawn:'Said no',withdrawn_earlier:'Said no on an earlier record',unknown:'No permission recorded',changed:'Address changed since they said yes'
});
export const OUTCOMES=Object.freeze({will_receive:'Will receive',skipped:'Will not receive',waiting:'Waiting',sent:'Sent',
 refused:'Refused by the email provider',notSent:'Not sent, can be tried again',unconfirmed:'Unconfirmed, may have arrived'});
const counters=['sent','skipped','refused','notSent','unconfirmed','unsubscribed','remaining'];
export function verifyReasons(rows,total){
 check(Array.isArray(rows)&&rows.every(row=>Object.hasOwn(SKIP_REASONS,row.reason)&&count(row.count)));
 check(rows.reduce((sum,row)=>sum+row.count,0)===total);
}
const verifyCounts=counts=>check(counters.every(key=>count(counts?.[key])));

export const canSend=(access,current,status)=>Boolean(mayManage(access)&&current&&status?.delivery==='on'&&status.current&&!status.send&&status.willReceive>0);
export const canContinue=(access,status)=>Boolean(mayManage(access)&&status?.delivery==='on'&&status.send&&status.send.counts.remaining+status.send.counts.notSent>0);
export function sendCommand(access,campaign,current,status,values){
 check(canSend(access,current,status),'You do not have permission to send this campaign.');
 const senderName=values.senderName.trim(),postalAddress=values.postalAddress.trim(),replyTo=values.replyTo.trim();
 check(senderName&&senderName.length<=100&&!/[<>"\\]/.test(senderName),'Enter a sender name of up to 100 characters, without quotes or angle brackets.');
 check(postalAddress&&postalAddress.length<=300,'Enter your postal address on one line, up to 300 characters.');
 check(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(replyTo),'Enter an email address for replies.');
 return {requestId:crypto.randomUUID(),expectedVersion:campaign.version,sourceDigest:campaign.sourceDigest,senderName,postalAddress,replyTo};
}

export function createSendApi(client){
 const path=campaign=>{check(id(campaign.campaignId));return '/marketing/campaigns/'+campaign.campaignId+'/send';};
 return {
  async status(campaign,page,signal){
   const data=await client.request(path(campaign)+'?version='+campaign.version+'&page='+page,{signal});
   check(data.campaignId===campaign.campaignId&&data.version===campaign.version&&['on','off'].includes(data.delivery)&&data.page===page);
   check(typeof data.current==='boolean'&&typeof data.hasMore==='boolean'&&count(data.recipientCount));
   check(Array.isArray(data.people)&&data.people.length<=25&&data.people.every(p=>text(p.partyName)&&Object.hasOwn(OUTCOMES,p.outcome)&&
    (p.outcome==='skipped')===Object.hasOwn(SKIP_REASONS,p.reason??'')));
   if(data.send){check(id(data.send.sendId)&&Number.isFinite(Date.parse(data.send.at)));verifyCounts(data.send.counts);}
   else{check(count(data.willReceive)&&data.willReceive<=data.recipientCount);verifyReasons(data.reasons,data.recipientCount-data.willReceive);}
   return data;
  },
  async start(campaign,body,signal){
   const result=await client.request(path(campaign),{method:'POST',body,signal});
   check(result.requestId===body.requestId&&result.campaignId===campaign.campaignId&&result.version===campaign.version&&id(result.sendId));
   return result;
  },
  async next(campaign,sendId,signal){
   const result=await client.request(path(campaign)+'/continue',{method:'POST',body:{sendId},signal});
   check(result.sendId===sendId&&typeof result.done==='boolean'&&[null,'notSent','unconfirmed'].includes(result.stopped));
   verifyCounts(result.counts);
   return result;
  }
 };
}
