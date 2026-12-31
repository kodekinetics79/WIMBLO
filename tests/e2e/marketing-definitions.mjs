import assert from 'node:assert/strict';
import {noOverflow,responseFor} from './core-journey.mjs';
import {button,checkPanel,createParty,navigate,runWorkspace} from './core-workspace-browser.mjs';

const root='/api/marketing';
const audiences=root+'/audiences',templates=root+'/templates';
const email='garden@example.test',excluded='other@example.test';
const audienceName='Garden volunteers',templateName='Garden notice';
const draft={name:templateName,subject:'Workshop planning',body:'Garden workshop\nFirst local draft.'};
const edited={...draft,subject:'Garden workshop planning',body:'Garden workshop\n\nMaterials & timing for the workshop.'};
const revised={...edited,body:edited.body+'\nAdditional planning notes.'};
const region=(page,name)=>page.getByRole('region',{name,exact:true});
const dialog=(page,name)=>page.getByRole('dialog',{name,exact:true});
const enter=(scope,label)=>button(scope,label).press('Enter');

async function read(pending,status=200){
 const response=await pending;
 assert.equal(response.status(),status,new URL(response.url()).pathname);
 return response.json();
}

async function contact(page,name,value){
 const person=await createParty(page,'person',name);
 await page.locator('[data-action="contact"]').click();
 const form=page.getByRole('form',{name:'Add contact',exact:true});
 await form.getByLabel('Contact value',{exact:true}).fill(value);
 await form.getByLabel('Primary contact',{exact:true}).check();
 const creating=responseFor(page,'/api/crm/parties/'+person.partyId+'/contacts','POST');
 await enter(form,'Add contact');
 const {contact}=await read(creating,201);
 await page.getByRole('list',{name:'Saved contacts'}).getByText(value,{exact:true}).waitFor();
 return {person,contact};
}

async function permission(page,fixture,grant){
 const path=root+'/contacts/'+fixture.contact.contactId;
 const row=page.getByRole('list',{name:'Email contacts'}).getByRole('listitem').filter({hasText:email});
 await enter(row,'Review permission');
 const label=grant?'Record consent':'Withdraw consent';
 await enter(region(page,'Email permission'),label);
 const form=dialog(page,label);
 await form.getByLabel(/^Reason/).fill(grant?'Local permission record 401':'Local withdrawal record 402');
 const posting=responseFor(page,path+'/decisions','POST'),refresh=responseFor(page,path,'GET');
 await enter(form,grant?'Confirm consent':'Confirm withdrawal');
 const result=await read(posting);
 assert.equal(result.action,grant?'grant':'withdraw');
 const {contact}=await read(refresh);
 assert.equal(contact.eligible,grant);
 await form.waitFor({state:'hidden'});
 await region(page,'Email permission').getByText(grant?'Eligible for planning':'Not eligible for planning',{exact:true}).waitFor();
 return contact;
}

async function save(page,form,submit,path,listPath,expectedVersion,loseReply=false){
 let original;
 if(loseReply){
  await page.route('**'+path,async route=>{
   const response=await route.fetch();
   original={status:response.status(),body:route.request().postDataJSON(),result:await response.json()};
   await route.abort('failed');
  },{times:1});
  await enter(form,submit);
  await form.getByRole('alert').filter({hasText:'Save unconfirmed.'}).waitFor();
  assert.equal(original.status,200);
  assert.equal(original.result.replayed,false);
  await enter(form,'Keep for retry');
  await form.waitFor({state:'hidden'});
  for(const label of ['Email permissions','Audiences'])assert.equal(await button(page,label).isDisabled(),true);
  await enter(page,'Resume save');
  await button(form,'Retry save').waitFor();
 }
 const posting=responseFor(page,path,'POST');
 const refresh=responseFor(page,listPath,'GET');
 await enter(form,loseReply?'Retry save':submit);
 const response=await posting;
 const body=response.request().postDataJSON(),result=await read(response);
 assert.equal(body.expectedVersion,expectedVersion);
 assert.equal(result.requestId,body.requestId);
 assert.equal(result.version,expectedVersion+1);
 assert.equal(result.replayed,loseReply);
 if(loseReply){
  assert.deepEqual(body,original.body);
  assert.deepEqual(result,{...original.result,replayed:true});
 }
 await form.waitFor({state:'hidden'});
 return {result,list:await read(refresh)};
}

async function switchTo(page,label,path){
 const loading=responseFor(page,path,'GET');
 await enter(page,label);
 return read(loading);
}

async function defineAudience(page,original=null){
 const label=original?'Edit audience':'New audience';
 await enter(page,label);
 const form=dialog(page,label);
 if(!original){
  await form.getByLabel(/^Audience name/).fill(audienceName);
  await page.keyboard.press('Tab');
  const type=form.getByRole('combobox',{name:/^Party type/});
  await type.and(page.locator(':focus')).waitFor();
  await type.selectOption('person');
  await checkPanel(page,form);
 }else await form.getByLabel(/^Tag/).fill('Unassigned garden tag');
 const path=original?audiences+'/'+original.audienceId:audiences;
 const {list,result}=await save(page,form,'Save audience',path,audiences,original?1:0);
 assert.equal(list.audiences.length,1);
 const [audience]=list.audiences;
 assert.deepEqual(audience,{audienceId:original?.audienceId??result.audienceId,name:audienceName,version:original?2:1,
  partyType:'person',tag:original?'Unassigned garden tag':null,list:null});
 return audience;
}

async function preview(page,audience,matched,eligible,contact=null,refresh=false){
 const path=audiences+'/'+audience.audienceId+'/preview';
 const pending=responseFor(page,path,'GET');
 await enter(page,refresh?'Refresh preview':'Preview audience');
 const response=await pending;
 assert.equal(new URL(response.url()).searchParams.get('version'),String(audience.version));
 const data=await read(response);
 assert.deepEqual(data.audience,audience);
 assert.equal(data.hasMore,false);
 assert.equal(data.page,1);
 assert.equal(data.matchedCount,matched);
 assert.equal(data.eligibleCount,eligible);
 assert.equal(data.excludedCount,matched-eligible);
 assert.match(data.sourceDigest,/^[0-9a-f]{64}$/);
 assert.ok(!JSON.stringify(data).includes(excluded));
 assert.equal(data.recipients.length,eligible);
 const panel=region(page,'Audience preview');
 for(const [label,value] of [['Matched',matched],['Eligible',eligible],['Excluded',matched-eligible]]){
  await panel.locator('dl > div').filter({has:page.getByText(label,{exact:true})}).locator('dd').filter({hasText:new RegExp('^'+value+'$')}).waitFor();
 }
 await panel.locator('code').filter({hasText:data.sourceDigest}).waitFor();
 if(contact){
  assert.deepEqual(data.recipients,[{partyId:contact.partyId,partyName:contact.partyName,partyVersion:contact.partyVersion,
   contactId:contact.contactId,contactVersion:contact.contactVersion,consentVersion:contact.version,email}]);
  await panel.getByText(email,{exact:true}).waitFor();
 }else{
  assert.ok(!JSON.stringify(data).includes(email));
  assert.equal(await panel.getByText(email,{exact:true}).count(),0);
 }
 await noOverflow(page);
 return data;
}

async function template(page,values,existing=null,approve=false){
 const label=approve?'Approve template':existing?'Edit template':'New template';
 await enter(page,label);
 const form=dialog(page,label);
 if(approve){
  await form.getByText(values.subject,{exact:true}).waitFor();
  await form.getByText(values.body,{exact:true}).waitFor();
 }else{
  await form.getByLabel(/^Template name/).fill(values.name);
  await form.getByLabel(/^Subject/).fill(values.subject);
  await form.getByLabel(/^Body/).fill(values.body);
 }
 const path=existing?templates+'/'+existing.templateId+(approve?'/approve':''):templates;
 const {result,list}=await save(page,form,approve?'Confirm approval':'Save draft',path,templates,existing?.version??0,approve);
 const status=approve?'approved':'draft';
 assert.equal(result.status,status);
 assert.equal(list.templates.length,1);
 const [saved]=list.templates;
 assert.deepEqual(saved,{...values,templateId:existing?.templateId??result.templateId,version:result.version,status});
 await page.getByRole('listitem').filter({hasText:templateName}).getByText(approve?'Approved':'Draft',{exact:true}).waitFor();
 await noOverflow(page);
 return saved;
}

async function persistedTemplates(page,reviewed){
 const list=await switchTo(page,'Templates',templates);
 assert.deepEqual(list.templates,[reviewed]);
 const row=page.getByRole('listitem').filter({hasText:templateName});
 await row.getByText('Draft',{exact:true}).waitFor();
 await row.getByText(reviewed.body,{exact:true}).waitFor();
 assert.equal(await row.getByText('Approved',{exact:true}).count(),0);
 assert.equal(await region(page,'Marketing').getByRole('button',{name:/^send\b/i}).count(),0);
 await noOverflow(page);
}

async function verifyStaff(staff,mobile,audience,expected,latest){
 await navigate(staff,mobile,'Marketing Read-only');
 await region(staff,'Marketing').getByText('Read-only',{exact:true}).waitFor();
 await persistedTemplates(staff,latest);
 for(const label of ['New template','Edit template','Approve template'])assert.equal(await button(staff,label).count(),0);
 const list=await switchTo(staff,'Audiences',audiences);
 assert.deepEqual(list.audiences,[audience]);
 await button(staff,'Preview audience').waitFor();
 for(const label of ['New audience','Edit audience'])assert.equal(await button(staff,label).count(),0);
 assert.deepEqual(await preview(staff,audience,0,0),expected);
 const denied=await staff.evaluate(async commands=>{
  const me=await (await fetch('/api/auth/me')).json();
  const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
  const results=[me.membership.role,Boolean(me.csrfToken)];
  for(const [path,fields] of commands){
   const body=JSON.stringify({...fields,requestId:crypto.randomUUID()});
   results.push((await fetch(path,{method:'POST',headers,body})).status);
  }
  return results;
 },[
  [templates+'/'+latest.templateId+'/approve',{expectedVersion:latest.version}],
  [audiences+'/'+audience.audienceId,{expectedVersion:audience.version,name:'Local boundary',partyType:'all',tag:null,list:null}]
 ]);
 assert.deepEqual(denied,['staff',true,403,403]);
}

async function exercise(page,viewer,account,mobile,recipient,inbox,worker,helper,staff){
 await navigate(page,mobile,'People & organizations');
 await contact(page,'Avery Brooks',excluded);
 const fixture=await contact(page,'Riley Morgan',email);
 await navigate(page,mobile,'Marketing');
 await region(page,'Marketing').getByText('Manage email permissions and plan audiences and messages.',{exact:true}).waitFor();
 const eligible=await permission(page,fixture,true);
 await switchTo(page,'Audiences',audiences);
 const audience=await defineAudience(page);
 const initial=await preview(page,audience,2,1,eligible);
 assert.deepEqual(await preview(page,audience,2,1,eligible,true),initial);

 await switchTo(page,'Email permissions',root+'/contacts');
 await permission(page,fixture,false);
 await switchTo(page,'Audiences',audiences);
 const removed=await preview(page,audience,2,0);
 assert.notEqual(removed.sourceDigest,initial.sourceDigest);
 await enter(page,'Back to audiences');
 const changed=await defineAudience(page,audience);
 const final=await preview(page,changed,0,0);
 assert.notEqual(final.sourceDigest,removed.sourceDigest);

 await switchTo(page,'Templates',templates);
 const one=await template(page,draft);
 const two=await template(page,edited,one);
 const three=await template(page,edited,two,true);
 const four=await template(page,revised,three);
 await page.reload();
 await persistedTemplates(page,four);
 const persisted=await switchTo(page,'Audiences',audiences);
 assert.deepEqual(persisted.audiences,[changed]);
 assert.deepEqual(await preview(page,changed,0,0),final);
 await verifyStaff(staff,mobile,changed,final,four);
 return {granted:true,audienceCreated:true,previewed:true,withdrawn:true,digestChanged:true,criteriaRevised:true,
  draft:true,edited:true,approved:true,approvalReset:true,exactRetry:true,reloaded:true,staffReadOnly:true,keyboard:true,noOverflow:true};
}

export async function runMarketingDefinitions(options){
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
