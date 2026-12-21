import {mayManage} from './MarketingApi.js';
import {createDefinitionsApi} from './MarketingDefinitionsApi.js';

const base='/marketing/campaigns';
const id=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const positive=n=>Number.isSafeInteger(n)&&n>0&&n<=2147483647;
const text=s=>typeof s==='string'&&s.isWellFormed()&&Boolean(s.trim());
const clean=s=>text(s)&&s.trim()===s&&s.length<=120&&!/[<>\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u.test(s);
const plain=s=>text(s)&&s.trim()===s&&s.length<=10000&&!/[\x00-\x09\x0b-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]|<[\/!?A-Za-z][^>]*>/u.test(s);
function check(valid,message='Could not verify campaign data.'){if(!valid)throw new Error(message);}
function pageNumber(page){check(positive(page)&&page<=9999999);}
function verifyCampaign(row){
 check([row.campaignId,row.audienceId,row.templateId].every(id));
 check([row.name,row.audienceName,row.templateName].every(clean));
 check([row.version,row.audienceVersion,row.templateVersion].every(positive));
 check(row.status==='draft'?row.recipientCount===null&&row.sourceDigest===null:
  row.status==='approved'&&positive(row.recipientCount)&&digest(row.sourceDigest));
}
function verifyDetail(data,campaignId,version,page){
 const {campaign,template,recipients,hasMore,current}=data;
 verifyCampaign(campaign);
 check(campaign.campaignId===campaignId&&campaign.version===version&&typeof current==='boolean');
 check(clean(template.subject)&&plain(template.body));
 const left=(campaign.recipientCount||0)-25*(page-1);
 check((page===1||left>0)&&data.page===page&&hasMore===(left>25)&&Array.isArray(recipients)&&recipients.length===Math.min(25,left));
 for(const r of recipients){
  check(id(r.partyId)&&id(r.contactId)&&text(r.partyName)&&text(r.email)&&positive(r.partyVersion)&&positive(r.contactVersion)&&positive(r.consentVersion));
 }
 for(const key of ['partyId','contactId'])check(new Set(recipients.map(r=>r[key])).size===recipients.length);
 return {campaign,template,recipients,current,page,hasMore};
}
const same=(row,expected)=>Object.entries(expected).every(([k,v])=>row[k]===v);
function canEdit(access,detail){
 check(mayManage(access)&&(!detail||detail.current),'Only an administrator can revise a current campaign.');
 if(detail)verifyCampaign(detail.campaign);
}
export function draftCommand(access,detail,title,audience,template){
 canEdit(access,detail);
 const row=detail?.campaign;
 const name=title.trim();
 check(clean(name)&&!/[\x00-\x1f\x7f-\x9f\u2028\u2029\ufeff]/u.test(title),
  'Enter a campaign name of 1 to 120 characters without angle brackets or hidden controls.');
 check(id(audience?.audienceId)&&positive(audience.version)&&clean(audience.name),'Choose a current audience.');
 check(id(template?.templateId)&&positive(template.version)&&clean(template.name)&&template.status==='approved','Choose an approved template.');
 const fields={name,audienceId:audience.audienceId,audienceVersion:audience.version,
  templateId:template.templateId,templateVersion:template.version};
 check(row?.status!=='draft'||!same(row,fields),'Change the campaign name, audience or template before saving.');
 return {path:base+(row?'/'+row.campaignId:''),campaignId:row?.campaignId,approve:false,
  body:{requestId:crypto.randomUUID(),expectedVersion:row?.version||0,...fields},
  expected:{...fields,audienceName:audience.name,templateName:template.name},template:{subject:template.subject,body:template.body}};
}
export function approvalCommand(access,detail,preview){
 canEdit(access,detail);
 const row=detail.campaign;
 check(row.status==='draft'&&preview?.audience?.audienceId===row.audienceId&&preview.audience.version===row.audienceVersion&&
  preview.audience.name===row.audienceName&&positive(preview.eligibleCount)&&digest(preview.sourceDigest),'Refresh the recipient preview before approving.');
 const {campaignId,name,audienceId,audienceVersion,audienceName,templateId,templateVersion,templateName}=row;
 return {path:base+'/'+campaignId+'/approve',campaignId,approve:true,
  body:{requestId:crypto.randomUUID(),expectedVersion:row.version,eligibleCount:preview.eligibleCount,sourceDigest:preview.sourceDigest},
  expected:{name,audienceId,audienceVersion,audienceName,templateId,templateVersion,templateName},template:detail.template};
}

async function currentSource(api,kind,key,expected,signal){
 for(let page=1;;page++){
  signal?.throwIfAborted();
  const {rows,hasMore}=await api.list(kind,page,signal);
  const source=rows.find(row=>row[key]===expected);
  if(source||!hasMore)return source;
 }
}
function conflict(){throw Object.assign(new Error('Review required.'),{status:409});}

export function createCampaignApi(client){
 return {
  async list(page,signal){
   pageNumber(page);
   const data=await client.request(base+'?page='+page,{signal});
   const {campaigns,hasMore}=data;
   check(data.page===page&&typeof hasMore==='boolean'&&Array.isArray(campaigns)&&campaigns.length<=25&&(!hasMore||campaigns.length===25));
   campaigns.forEach(verifyCampaign);
   check(new Set(campaigns.map(row=>row.campaignId)).size===campaigns.length);
   return {campaigns,page,hasMore};
  },
  async detail(campaignId,version,page,signal){
   check(id(campaignId)&&positive(version));pageNumber(page);
   const data=await client.request(base+'/'+campaignId+'?version='+version+'&page='+page,{signal});
   return verifyDetail(data,campaignId,version,page);
  },
  async preview(detail,page,signal,before){
   const {campaign:row,template}=detail;
   check(detail.current&&row.status==='draft');
   const api=createDefinitionsApi(client);
   const [audience,approved]=await Promise.all([
    currentSource(api,'audiences','audienceId',row.audienceId,signal),
    currentSource(api,'templates','templateId',row.templateId,signal)
   ]);
   if(audience?.version!==row.audienceVersion||audience.name!==row.audienceName||
    approved?.version!==row.templateVersion||approved.name!==row.templateName||approved.status!=='approved'||!same(approved,template))conflict();
   signal?.throwIfAborted();
   const data=await api.preview(audience,page,signal);
   if(before&&(before.sourceDigest!==data.sourceDigest||before.matchedCount!==data.matchedCount||before.eligibleCount!==data.eligibleCount))conflict();
   return data;
  },
  async save({path,body,campaignId,approve},signal){
   const result=await client.request(path,{method:'POST',body,signal});
   check(result.requestId===body.requestId&&result.version===body.expectedVersion+1&&typeof result.replayed==='boolean');
   check(id(result.campaignId)&&(!campaignId||result.campaignId===campaignId));
   check(result.status===(approve?'approved':'draft')&&result.recipientCount===(approve?body.eligibleCount:null)&&
    result.sourceDigest===(approve?body.sourceDigest:null));
   return result;
  }
 };
}
export function confirmSaved(detail,{command,result}){
 const {campaign,template}=detail;
 check(same(campaign,command.expected)&&same(template,command.template));
 check(campaign.status===result.status&&campaign.sourceDigest===result.sourceDigest&&campaign.recipientCount===result.recipientCount);
 return command.approve?'Approval recorded. No email was sent.':'Draft saved.';
}
