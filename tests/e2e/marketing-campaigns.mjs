import assert from 'node:assert/strict';
import {noOverflow,responseFor} from './core-journey.mjs';
import {button,checkPanel,createParty,navigate,runWorkspace} from './core-workspace-browser.mjs';

const root='/api/marketing',campaigns=root+'/campaigns';
const email='workshop@example.test',name='Garden workshop planning';
const copy={subject:'Community garden workshop',body:'Workshop plans\n\nMaterials & timing.'};
const audienceName='Garden volunteers',templateName='Workshop notice';
const dialog=(page,name)=>page.getByRole('dialog',{name,exact:true});
const region=(page,name)=>page.getByRole('region',{name,exact:true});
const enter=(scope,label)=>button(scope,label).press('Enter');
const show=(scope,text)=>scope.getByText(text,{exact:true}).waitFor();

async function read(pending,status=200){
 const response=await pending;
 assert.equal(response.status(),status,new URL(response.url()).pathname);
 return response.json();
}

// Use the signed-in browser and the real routes for fixture setup and
// independent permission changes while the campaign dialog remains open.
async function request(page,path,fields=null,status=200){
 const result=await page.evaluate(async({path,fields})=>{
  const options={};
  if(fields){
   const me=await (await fetch('/api/auth/me')).json();
   if(!me.csrfToken)throw new Error('Missing CSRF token');
   options.method='POST';
   options.headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
   options.body=JSON.stringify({requestId:crypto.randomUUID(),...fields});
  }
  const response=await fetch(path,options);
  return {status:response.status,data:response.ok?await response.json():null};
 },{path,fields});
 assert.equal(result.status,status,path);
 return result.data;
}

async function decide(page,contactId,action,expectedVersion){
 const path=root+'/contacts/'+contactId;
 const {contact}=await request(page,path+'?page=1');
 assert.equal(contact.version,expectedVersion);
 const {contactVersion,partyVersion}=contact;
 const result=await request(page,path+'/decisions',{action,expectedVersion,contactVersion,partyVersion,
  reason:'Local planning permission record '+(expectedVersion+1)});
 assert.equal(result.version,expectedVersion+1);
 const fresh=(await request(page,path+'?page=1')).contact;
 assert.equal(fresh.version,result.version);
 assert.equal(fresh.eligible,action==='grant');
 return fresh;
}

async function prepare(page,mobile){
 await navigate(page,mobile,'People & organizations');
 const person=await createParty(page,'person','Riley Morgan');
 await page.locator('[data-action="contact"]').click();
 const form=page.getByRole('form',{name:'Add contact',exact:true});
 await form.getByLabel('Contact value',{exact:true}).fill(email);
 await form.getByLabel('Primary contact',{exact:true}).check();
 const adding=responseFor(page,'/api/crm/parties/'+person.partyId+'/contacts','POST');
 await enter(form,'Add contact');
 const {contact}=await read(adding,201);
 await show(page.getByRole('list',{name:'Saved contacts'}),email);
 const granted=await decide(page,contact.contactId,'grant',0);
 const {audienceId}=await request(page,root+'/audiences',{expectedVersion:0,name:audienceName,partyType:'person',tag:null,list:null});
 const {templateId}=await request(page,root+'/templates',{expectedVersion:0,name:templateName,...copy});
 const approved=await request(page,root+'/templates/'+templateId+'/approve',{expectedVersion:1});
 assert.equal(approved.status,'approved');
 assert.equal(approved.version,2);
 await request(page,root+'/templates',{expectedVersion:0,name:'Unapproved notes',...copy});
 return {granted,fields:{name,audienceId,audienceVersion:1,templateId,templateVersion:2}};
}

async function listing(page,campaign=null){
 const loading=responseFor(page,campaigns,'GET');
 await enter(page,'Campaigns');
 assert.deepEqual(await read(loading),{campaigns:campaign?[campaign]:[],page:1,hasMore:false});
}

async function detail(page,pending,campaign,recipients=[],current=true){
 const response=await pending;
 const url=new URL(response.url());
 assert.equal(url.pathname,campaigns+'/'+campaign.campaignId);
 assert.equal(url.searchParams.get('version'),String(campaign.version));
 const data=await read(response);
 assert.deepEqual(data,{campaign,template:copy,recipients,page:1,hasMore:false,current});
 const panel=region(page,'Campaign details');
 await show(panel,campaign.status==='draft'?'Draft':'Approved');
 if(campaign.status==='draft')await show(panel,'Not sent');
 assert.equal(await panel.getByRole('button',{name:/^send\b/i}).count(),0);
 if(campaign.status==='approved'){
  const snapshot=region(page,'Recipient snapshot');
  await snapshot.locator('code').filter({hasText:campaign.sourceDigest}).waitFor();
  await show(snapshot,email);
 }else assert.equal(await region(page,'Recipient snapshot').count(),0);
 await noOverflow(page);
}

async function open(page,label,campaign,recipients=[],current=true){
 const loading=responseFor(page,campaigns+'/'+campaign.campaignId,'GET');
 await enter(page,label);
 await detail(page,loading,campaign,recipients,current);
}

async function draft(page,fields,original=null){
 const label=original?'Edit campaign':'New campaign';
 const audienceList=responseFor(page,root+'/audiences','GET'),templateList=responseFor(page,root+'/templates','GET');
 await enter(page,label);
 const [audiences,templates]=await Promise.all([read(audienceList),read(templateList)]);
 assert.equal(audiences.audiences.length,1);
 assert.equal(templates.templates.length,2);
 const form=dialog(page,label);
 const audience=form.getByRole('combobox',{name:/^Audience/});
 const template=form.getByRole('combobox',{name:/^Approved template/});
 if(!original){
  const title=form.getByLabel(/^Campaign name/);
  await title.fill(name);
  await title.press('Tab');
  await audience.and(page.locator(':focus')).waitFor();
  await audience.selectOption(fields.audienceId);
  await audience.press('Tab');
  await template.and(page.locator(':focus')).waitFor();
  await template.selectOption(fields.templateId);
  await checkPanel(page,form);
 }
 assert.equal(await template.locator('option').filter({hasText:'Unapproved notes'}).count(),0);
 assert.equal(await audience.inputValue(),fields.audienceId);
 assert.equal(await template.inputValue(),fields.templateId);
 const expectedVersion=original?.version??0;
 const posting=responseFor(page,original?campaigns+'/'+original.campaignId:campaigns,'POST');
 const loading=page.waitForResponse(response=>response.request().method()==='GET'&&new URL(response.url()).pathname.startsWith(campaigns+'/'));
 await enter(form,'Save draft');
 const response=await posting;
 const body=response.request().postDataJSON(),result=await read(response);
 assert.deepEqual(body,{...fields,requestId:result.requestId,expectedVersion});
 const campaignId=original?.campaignId??result.campaignId;
 const receipt={campaignId,version:expectedVersion+1,status:'draft',recipientCount:null,sourceDigest:null};
 assert.deepEqual(result,{...receipt,requestId:body.requestId,replayed:false});
 const campaign={...receipt,...fields,audienceName,templateName};
 await form.waitFor({state:'hidden'});
 await detail(page,loading,campaign);
 return campaign;
}

async function review(page,campaign,contact){
 const path=root+'/audiences/'+campaign.audienceId+'/preview';
 const loading=responseFor(page,path,'GET');
 await enter(page,'Preview recipients');
 const data=await read(loading);
 assert.equal(data.audience.version,campaign.audienceVersion);
 assert.deepEqual([data.matchedCount,data.eligibleCount,data.excludedCount],[1,1,0]);
 const {partyId,partyName,partyVersion,contactId,contactVersion,version:consentVersion}=contact;
 assert.deepEqual(data.recipients,[{partyId,partyName,partyVersion,contactId,email,contactVersion,consentVersion}]);
 assert.match(data.sourceDigest,/^[0-9a-f]{64}$/);
 const preview=region(page,'Live preview');
 await show(preview,email);
 await preview.locator('code').filter({hasText:data.sourceDigest}).waitFor();
 for(const [label,value] of [['Matched',1],['Eligible',1],['Excluded',0]]){
  await preview.locator('dl > div').filter({has:page.getByText(label,{exact:true})}).locator('dd').filter({hasText:new RegExp('^'+value+'$')}).waitFor();
 }
 await noOverflow(page);
 await enter(page,'Approve campaign');
 const form=dialog(page,'Approve campaign');
 await show(form,copy.subject);
 await show(form,copy.body);
 await form.locator('code').filter({hasText:data.sourceDigest}).waitFor();
 return {form,recipients:data.recipients,command:{sourceDigest:data.sourceDigest,eligibleCount:1,expectedVersion:campaign.version}};
}

async function stale(page,campaign,granted){
 const {form,command}=await review(page,campaign,granted);
 await decide(page,granted.contactId,'withdraw',1);
 const path=campaigns+'/'+campaign.campaignId;
 const posting=responseFor(page,path+'/approve','POST');
 await enter(form,'Confirm approval');
 const response=await posting;
 assert.equal(response.status(),409);
 const body=response.request().postDataJSON();
 assert.deepEqual(body,{requestId:body.requestId,...command});
 await form.waitFor({state:'hidden'});
 await page.getByRole('alert').filter({hasText:'Review required.'}).waitFor();
 const fresh=await decide(page,granted.contactId,'grant',2);
 await open(page,'Reload',campaign);
 return {fresh,staleDigest:command.sourceDigest};
}

async function approve(page,campaign,{fresh,staleDigest}){
 const {form,recipients,command}=await review(page,campaign,fresh);
 assert.notEqual(command.sourceDigest,staleDigest);
 const path=campaigns+'/'+campaign.campaignId;
 let original;
 // Commit to the local service. Only the reply to the browser is dropped.
 await page.route('**'+path+'/approve',async route=>{
  const response=await route.fetch();
  original={status:response.status(),body:route.request().postDataJSON(),result:await response.json()};
  await route.abort('failed');
 },{times:1});
 await enter(form,'Confirm approval');
 await form.getByRole('alert').filter({hasText:'Save unconfirmed.'}).waitFor();
 const {status,body,result}=original;
 assert.equal(status,200);
 assert.deepEqual(body,{requestId:result.requestId,...command});
 const receipt={campaignId:campaign.campaignId,version:2,status:'approved',recipientCount:1,sourceDigest:command.sourceDigest};
 assert.deepEqual(result,{...receipt,requestId:body.requestId,replayed:false});
 await enter(form,'Keep for retry');
 await form.waitFor({state:'hidden'});
 for(const label of ['Email permissions','Audiences','Templates'])assert.equal(await button(page,label).isDisabled(),true);
 // A later withdrawal must affect live planning without rewriting the receipt.
 await decide(page,fresh.contactId,'withdraw',3);
 const live=await request(page,root+'/audiences/'+campaign.audienceId+'/preview?version='+campaign.audienceVersion+'&page=1');
 assert.equal(live.eligibleCount,0);
 assert.deepEqual(live.recipients,[]);
 assert.notEqual(live.sourceDigest,command.sourceDigest);
 await enter(page,'Resume save');
 const posting=responseFor(page,path+'/approve','POST'),loading=responseFor(page,path,'GET');
 await enter(form,'Retry save');
 const response=await posting;
 assert.deepEqual(response.request().postDataJSON(),body);
 assert.deepEqual(await read(response),{...result,replayed:true});
 const approved={...campaign,...receipt};
 await form.waitFor({state:'hidden'});
 await detail(page,loading,approved,recipients);
 return {approved,recipients,command};
}

async function exercise(page,viewer,account,mobile,recipient,inbox,worker,helper,staff){
 const {fields,granted}=await prepare(page,mobile);
 await navigate(page,mobile,'Marketing');
 await listing(page);
 const initial=await draft(page,fields);
 const recovered=await stale(page,initial,granted);
 const {approved,recipients,command}=await approve(page,initial,recovered);

 await page.reload();
 await listing(page,approved);
 const runPath=campaigns+'/'+approved.campaignId+'/test-run';
 const checking=responseFor(page,runPath,'GET');
 await open(page,'Open campaign',approved,recipients);
 assert.deepEqual(await read(checking),{mode:'disabled',sent:0,current:true,eligible:false,run:null});
 // Delivery is off: the panel says so and offers no way to send.
 const send=region(page,'Send');
 await show(send,'Not available yet: no email provider is connected.');
 assert.equal(await send.getByRole('button').count(),0);
 assert.equal(await region(page,'Test run').count(),0);
 assert.equal(await page.getByRole('region',{name:'Results',exact:true}).count(),0);
 await noOverflow(page);
 const latest=await draft(page,fields,approved);
 await open(page,'Previous version',approved,recipients,false);
 await open(page,'Next version',latest);

 await navigate(staff,mobile,'Marketing Read-only');
 await listing(staff,latest);
 await button(staff,'Open campaign').waitFor();
 assert.equal(await button(staff,'New campaign').count(),0);
 await open(staff,'Open campaign',latest);
 for(const label of ['Edit campaign','Approve campaign'])assert.equal(await button(staff,label).count(),0);
 await open(staff,'Previous version',approved,recipients,false);
 const path=campaigns+'/'+latest.campaignId;
 await request(staff,path,{...fields,expectedVersion:latest.version,name:'Boundary test'},403);
 await request(staff,path+'/approve',{...command,expectedVersion:latest.version},403);
 await request(viewer,path+'?version=2&page=1',null,403);
 return {audienceSelected:true,templateSelected:true,draft:true,previewed:true,staleDenied:true,freshGrant:true,
  exactRetry:true,approved:true,withdrawn:true,reloaded:true,frozenSnapshot:true,disabled:true,notSent:true,history:true,
  staffReadOnly:true,keyboard:true,noOverflow:true};
}

export async function runMarketingCampaigns(options){
 const journeys=[];
 let schemaVersion;
 for(const viewport of ['desktop','mobile']){
  const result=await runWorkspace(options,exercise,{includeMarketing:true,includeStaff:true,includeStaffPage:true,viewports:[viewport]});
  assert.equal(result.cleanup,true);
  journeys.push(...result.journeys);
  schemaVersion=result.schemaVersion;
 }
 return {journeys,cleanup:true,schemaVersion};
}

export {prepare,decide,listing,draft,review,detail,open,request};
