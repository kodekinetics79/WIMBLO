import {mayManage} from './MarketingApi.js';

const id=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const positive=v=>Number.isSafeInteger(v)&&v>0;
const time=v=>typeof v==='string'&&v.endsWith('Z')&&Number.isFinite(Date.parse(v));
function check(valid){if(!valid)throw new Error('Could not verify the simulation record.');}
function path(campaign){
 check(campaign.status==='approved'&&id(campaign.campaignId)&&positive(campaign.version)&&positive(campaign.recipientCount));
 check(typeof campaign.sourceDigest==='string'&&/^[0-9a-f]{64}$/.test(campaign.sourceDigest));
 return '/marketing/campaigns/'+campaign.campaignId+'/test-run';
}
function verify(campaign,{mode,sent,current,eligible,run}){
 check(['disabled','test_only'].includes(mode)&&sent===0&&typeof current==='boolean'&&typeof eligible==='boolean'&&(current||!eligible));
 if(run!==null){
  check(id(run.runId)&&run.version===campaign.version&&run.simulatedCount===campaign.recipientCount&&time(run.at));
  check(Array.isArray(run.events)&&run.events.length===1);
  const [event]=run.events;
  check(id(event.eventId)&&event.kind==='simulation_completed'&&time(event.at));
 }
 return {mode,sent,current,eligible,run};
}
export function canSimulate(access,current,status){
 return Boolean(mayManage(access)&&current&&status?.mode==='test_only'&&status.current&&status.eligible&&!status.run&&status.sent===0);
}
export function runCommand(access,campaign,current,status){
 check(canSimulate(access,current,verify(campaign,status)));
 return {path:path(campaign),body:{requestId:crypto.randomUUID(),expectedVersion:campaign.version,sourceDigest:campaign.sourceDigest}};
}
export function createRunApi(client){
 return {
  async status(campaign,signal,saved){
   const data=await client.request(path(campaign)+'?version='+campaign.version,{signal});
   const result=verify(campaign,data);
   if(saved)check(result.run?.runId===saved.runId);
   return result;
  },
  async simulate(campaign,command,signal){
   const url=path(campaign);
   const {requestId,expectedVersion,sourceDigest}=command.body;
   check(url===command.path&&expectedVersion===campaign.version&&sourceDigest===campaign.sourceDigest&&id(requestId));
   const result=await client.request(url,{method:'POST',body:command.body,signal});
   check(result.requestId===requestId&&result.campaignId===campaign.campaignId&&result.version===campaign.version);
   check(id(result.runId)&&result.simulatedCount===campaign.recipientCount&&result.sent===0&&typeof result.replayed==='boolean');
   return result;
  }
 };
}
