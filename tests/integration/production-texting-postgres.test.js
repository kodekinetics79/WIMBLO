// Text messaging (migration 113): consent asked at send time, STOP/START/HELP, signed webhooks, quiet hours, the daily
// limit, no second send, campaigns, merge, import reversal and backup. The provider is always a fake.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createMarketingDefinitionService} from '../../server/production/marketingDefinitions.js';
import {createTwilioProvider,signatureFor} from '../../server/production/texting/smsProvider.js';
import {createSmsSecrets} from '../../server/production/texting/smsSecrets.js';
import {createTextingService} from '../../server/production/texting/textingService.js';
import {createTextingWebhooks} from '../../server/production/texting/textingWebhooks.js';
import {backup,code,mergeFixture,refusesDamaged,restoresEqual} from './partyMergeFixture.js';
import {createProductionHarness} from '../e2e/production-harness.mjs';

const ORIGIN='https://crm.example.test',TOKEN='fixture-auth-token-0000',SID='AC'+'0123456789abcdef'.repeat(2),FROM='+15550100000';
const refused=(status,pattern)=>error=>error.status===status&&(!pattern||pattern.test(error.message));
// Yesterday at midday: never quiet, and never ahead of the database clock.
const noon=new Date(Date.now()-86400_000);noon.setUTCHours(12,0,0,0);
const settingsBody=extra=>({expectedVersion:0,enabled:true,accountSid:SID,authToken:TOKEN,fromNumber:FROM,messagingServiceSid:'',
 countryCode:'1',quietStart:1260,quietEnd:540,dailyLimit:200,priceMicros:8300,helpReply:'Hope Fund. Reply STOP to opt out.',...extra});

async function workspace(f,{zone='UTC'}={}){
 const w=await f.world({modules:['core','marketing']}),members={owner:w.context()};
 const setZone=value=>f.owner.withAdminSession(s=>s.query("UPDATE wimblo_platform.tenant_modules SET config=config||jsonb_build_object('displayTimezone',$2::text) WHERE tenant_id=$1 AND module_key='core'",[w.tenantId,value]));
 if(zone)await setZone(zone);
 const identityId=randomUUID();
 await f.owner.withAdminSession(async s=>{
  await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Sam Staff','fixture')",[identityId,`${identityId}@example.invalid`]);
  await s.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'staff','active')",[randomUUID(),w.tenantId,identityId]);
  const {rows:[m]}=await s.query('SELECT version FROM wimblo_platform.memberships WHERE tenant_id=$1 AND identity_id=$2',[w.tenantId,identityId]);
  members.staff=w.context(identityId,'staff',m.version);
 });
 const as=(role,fn)=>w.run(fn,members[role]);
 const time={now:noon},clock=()=>time.now;
 // The fake provider keeps Twilio's real signature check and records what it was asked to send.
 const outbox=[],logs=[],fake={answer:async()=>{}};
 const real=createTwilioProvider({fetch:()=>assert.fail('A test must never call the provider.')});
 const smsProvider={verify:real.verify,async send(message){outbox.push(message);await fake.answer(message);return {sid:`SM${randomUUID().replaceAll('-','')}`};}};
 const secrets=createSmsSecrets('11'.repeat(32));
 const service=createTextingService({...f.deps,clock,smsProvider,secrets,appOrigin:ORIGIN,log:line=>logs.push(line)});
 const hooks=createTextingWebhooks({tenantPool:f.tenantPool,smsProvider,secrets,appOrigin:ORIGIN,clock});
 const definitions=createMarketingDefinitionService({...f.deps,clock,controlRepository:{listAssignmentMembers:async()=>[]}});

 const save=(extra,role='owner')=>as(role,auth=>service.saveSettings({auth,body:settingsBody(extra)}));
 const phone=async(partyId,value)=>{
  const contactId=randomUUID();
  await w.q("INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value,is_primary) VALUES($1,$2,$3,'phone',$4,$4,true)",[w.tenantId,contactId,partyId,value]);
  return contactId;
 };
 const someone=async(name,number)=>{const partyId=await w.person(name);return {partyId,contactId:await phone(partyId,number),phone:number};};
 const consent=(contactId,action='grant',role='staff')=>as(role,auth=>service.consent({auth,body:{contactId,action,reason:'Told us on the phone'}}));
 const agreed=async(name,number)=>{const p=await someone(name,number);await consent(p.contactId);return p;};
 const send=(body,role='staff')=>as(role,auth=>service.send({auth,body:{requestId:randomUUID(),body:'Hello from us',...body}}));
 const signed=(path,params)=>({params,signature:signatureFor(TOKEN,ORIGIN+path,params)});
 const inbound=(From,Body,MessageSid=`SM${randomUUID().replaceAll('-','')}`)=>
  hooks.inbound(w.tenantId,signed(`/sms-hooks/${w.tenantId}/inbound`,{AccountSid:SID,From,To:FROM,Body,MessageSid}));
 const report=(messageId,params)=>hooks.status(w.tenantId,messageId,signed(`/sms-hooks/${w.tenantId}/status/${messageId}`,{AccountSid:SID,...params}));
 const messages=()=>w.q('SELECT * FROM sms_messages ORDER BY created_at,message_id');
 const audience=async()=>(await as('owner',auth=>definitions.saveAudience({auth,body:{requestId:randomUUID(),expectedVersion:0,name:'Everyone',partyType:'all',tag:null,list:null,giving:null}}))).audienceId;
 return {...w,as,time,outbox,logs,fake,service,hooks,setZone,save,phone,someone,consent,agreed,send,signed,inbound,report,messages,audience};
}

test('Single texts: off until set up, consent at send time, quiet hours, daily limit, no second send',async t=>{
 const f=await mergeFixture(t),w=await workspace(f);
 const ada=await w.someone('Ada Lee','+15550100001');
 await assert.rejects(w.send({contactId:ada.contactId}),refused(409,/turned off/));
 await assert.rejects(w.save({},'staff'),refused(403));
 const view=await w.save();
 assert.equal(view.hasToken,true);assert.equal(view.inboundUrl,`${ORIGIN}/sms-hooks/${w.tenantId}/inbound`);
 assert.ok(!JSON.stringify(view).includes(TOKEN),'the token is never returned');
 const [stored]=await w.q('SELECT token_cipher FROM sms_settings');
 assert.ok(stored.token_cipher.startsWith('v1.')&&!stored.token_cipher.includes(TOKEN));
 const staffView=await w.as('staff',auth=>w.service.settings({auth}));
 assert.equal('accountSid' in staffView,false);
 await assert.rejects(w.save({expectedVersion:0}),refused(409,/changed/));

 await assert.rejects(w.send({contactId:ada.contactId}),refused(409,/agreed to be texted/));
 assert.equal(w.outbox.length,0);
 await w.consent(ada.contactId);
 const requestId=randomUUID(),first=await w.send({contactId:ada.contactId,requestId});
 assert.equal(first.status,'sent');assert.equal(w.outbox.length,1);
 assert.equal(w.outbox[0].to,ada.phone);assert.equal(w.outbox[0].authToken,TOKEN);
 assert.equal(w.outbox[0].statusCallback,`${ORIGIN}/sms-hooks/${w.tenantId}/status/${first.messageId}`);
 const again=await w.send({contactId:ada.contactId,requestId});
 assert.equal(again.replayed,true);assert.equal(again.messageId,first.messageId);assert.equal(w.outbox.length,1);
 await assert.rejects(w.send({contactId:ada.contactId,requestId,body:'Something else'}),refused(409,/already used/));

 w.time.now=new Date(noon.getTime()+10*3600_000);
 await assert.rejects(w.send({contactId:ada.contactId}),refused(409,/quiet hours/));
 w.time.now=noon;

 // What the provider answers decides what is recorded; nothing is ever sent again.
 w.fake.answer=async()=>{throw Object.assign(new Error('no'),{refused:true,errorCode:30003});};
 assert.equal((await w.send({contactId:ada.contactId})).status,'failed');
 w.fake.answer=async()=>{throw new Error('timeout');};
 assert.equal((await w.send({contactId:ada.contactId})).status,'unconfirmed');
 w.fake.answer=async()=>{throw Object.assign(new Error('later'),{retry:true,errorCode:20429});};
 assert.equal((await w.send({contactId:ada.contactId})).status,'not_sent');
 w.fake.answer=async()=>{};

 await w.save({expectedVersion:1,authToken:undefined,dailyLimit:3});
 await assert.rejects(w.send({contactId:ada.contactId}),refused(409,/daily text limit/));
 assert.equal(w.outbox.length,4);

 const person=await w.as('staff',auth=>w.service.person({auth,partyId:ada.partyId}));
 assert.equal(person.numbers[0].allowed,true);assert.equal(person.messages.length,4);assert.equal(person.history.length,1);
 const timeline=await w.run(()=>f.repository.listTimeline({tenantId:w.tenantId,subjectId:ada.partyId}));
 assert.equal(timeline.items.filter(item=>item.kind==='text').length,2,'refused and unsent messages are not history');
 assert.ok(timeline.items.filter(item=>item.kind==='text').every(item=>/^Text (sent|received): /.test(item.summary??item.title??'')),'each entry says which way the text went');
});

test('Replies: signed webhooks, STOP, START, HELP, delivery reports and the inbox',async t=>{
 const f=await mergeFixture(t),w=await workspace(f);
 await w.save();
 const ada=await w.agreed('Ada Lee','+15550100001');
 const sent=await w.send({contactId:ada.contactId});

 const forged={params:{AccountSid:SID,From:ada.phone,Body:'STOP',MessageSid:'SMforged'},signature:'bm90IGl0'};
 assert.equal(await w.hooks.inbound(w.tenantId,forged),null);
 const path=`/sms-hooks/${w.tenantId}/inbound`;
 assert.equal(await w.hooks.inbound(w.tenantId,w.signed(path,{AccountSid:'AC'+'f'.repeat(32),From:ada.phone,Body:'STOP',MessageSid:'SMother'})),null);
 assert.equal(await w.hooks.inbound(randomUUID(),w.signed(path,forged.params)),null);
 assert.equal(await w.hooks.inbound('not-a-workspace',forged),null);
 assert.equal((await w.messages()).length,1);

 await w.report(sent.messageId,{MessageStatus:'delivered',MessageSid:(await w.messages())[0].provider_sid});
 assert.equal((await w.messages())[0].status,'delivered');
 // A late, older report changes nothing.
 await w.report(sent.messageId,{MessageStatus:'sent',MessageSid:(await w.messages())[0].provider_sid});
 assert.equal((await w.messages())[0].status,'delivered');

 assert.deepEqual(await w.inbound(ada.phone,'Yes please','SMfirst'),{reply:''});
 await w.inbound(ada.phone,'Yes please','SMfirst');
 assert.equal((await w.messages()).filter(m=>m.direction==='in').length,1,'a repeated delivery is one message');
 assert.equal((await w.inbound(ada.phone,'help')).reply,'Hope Fund. Reply STOP to opt out.');

 await w.inbound(ada.phone,' Stop. ');
 await assert.rejects(w.send({contactId:ada.contactId}),refused(409,/asked not to be texted/));
 await assert.rejects(w.send({phone:ada.phone}),refused(409,/asked not to be texted/));
 await w.inbound(ada.phone,'START');
 assert.equal((await w.send({phone:ada.phone})).partyId,ada.partyId);

 const box=await w.as('staff',auth=>w.service.inbox({auth}));
 assert.equal(box.conversations.length,1);assert.equal(box.conversations[0].partyName,'Ada Lee');assert.equal(box.conversations[0].unread,4);
 const thread=await w.as('staff',auth=>w.service.thread({auth,body:{phone:ada.phone}}));
 assert.equal(thread.allowed,true);assert.equal(thread.messages.length,6);
 assert.equal((await w.as('staff',auth=>w.service.inbox({auth}))).conversations[0].unread,0);

 // STOP is honoured with texting turned off, and from a number nobody has.
 await w.save({expectedVersion:1,authToken:undefined,enabled:false});
 await w.inbound(ada.phone,'STOP');await w.inbound('+15550109999','STOP');
 const answers=await w.q("SELECT phone,action FROM sms_consent_events WHERE action='withdraw' ORDER BY phone,version");
 assert.deepEqual(answers.map(a=>a.phone),[ada.phone,ada.phone,'+15550109999']);

 // The provider saying the number opted out is recorded too.
 await w.save({expectedVersion:2,authToken:undefined});
 const bo=await w.agreed('Bo Kim','+15550100002');
 const other=await w.send({contactId:bo.contactId});
 await w.report(other.messageId,{MessageStatus:'undelivered',ErrorCode:'21610',MessageSid:(await w.messages()).find(m=>m.message_id===other.messageId).provider_sid});
 await assert.rejects(w.send({contactId:bo.contactId}),refused(409,/asked not to be texted/));
});

test('Text campaigns: only people who agreed, asked again for each message, stops and resumes safely',async t=>{
 const f=await mergeFixture(t),w=await workspace(f);
 await w.save({dailyLimit:2});
 const ada=await w.agreed('Ada Lee','+15550100001'),bo=await w.agreed('Bo Kim','+15550100002'),cy=await w.agreed('Cy Roe','+15550100003');
 await w.agreed('Twin','5550100001');
 await w.someone('Never Asked','+15550100004');await w.person('No Phone');
 const audienceId=await w.audience(),command={audienceId,version:1,body:'Spring open day is Saturday.'};
 const preview=await w.as('owner',auth=>w.service.preview({auth,body:command}));
 assert.equal(preview.willReceive,3);assert.match(preview.body,/Reply STOP to opt out\./);
 assert.deepEqual(Object.fromEntries(preview.reasons.map(r=>[r.reason,r.count])),{shared_number:1,unknown:1,no_phone:1});
 assert.equal(preview.estimate.costMicros,3*preview.estimate.segments*8300);
 await assert.rejects(w.as('staff',auth=>w.service.preview({auth,body:command})),refused(403));
 const start=body=>w.as('owner',auth=>w.service.start({auth,body}));
 await assert.rejects(start({...command,requestId:randomUUID(),name:'Open day',expectedCount:4}),refused(409,/changed/));
 const requestId=randomUUID(),campaign=await start({...command,requestId,name:'Open day',expectedCount:3});
 assert.equal(campaign.counts.queued,3);assert.equal(w.outbox.length,0);
 assert.equal((await start({...command,requestId,name:'Open day',expectedCount:3})).replayed,true);
 assert.equal((await w.messages()).length,3);
 const next=()=>w.as('owner',auth=>w.service.next({auth,campaignId:campaign.campaignId}));

 w.time.now=new Date(noon.getTime()+10*3600_000);
 assert.equal((await next()).stopped,'quietHours');assert.equal(w.outbox.length,0);
 w.time.now=noon;
 // One person opts out after the campaign was queued.
 await w.inbound(cy.phone,'stop');
 let view=await next();
 assert.equal(w.outbox.length,2);
 view=await next();
 assert.equal(w.outbox.length,2);
 assert.deepEqual([view.counts.sent,view.counts.skipped,view.counts.queued,view.done],[2,1,0,true]);
 assert.deepEqual(new Set(w.outbox.map(m=>m.to)),new Set([ada.phone,bo.phone]));
 const list=await w.as('owner',auth=>w.service.campaigns({auth}));
 assert.equal(list.campaigns.length,1);

 const second=await start({...command,requestId:randomUUID(),name:'Reminder',expectedCount:2});
 const more=await w.as('owner',auth=>w.service.next({auth,campaignId:second.campaignId}));
 assert.equal(more.stopped,'dailyLimit');assert.equal(more.counts.queued,2);assert.equal(w.outbox.length,2);
});

test('The database holds the same rules, and merge, import reversal and backup keep the history',async t=>{
 const f=await mergeFixture(t),w=await workspace(f);
 await w.save();
 const ada=await w.someone('Ada Lee','+15550100001');
 const insert=status=>w.q(`INSERT INTO sms_messages(tenant_id,message_id,direction,phone,party_id,contact_id,body,segments,status,actor_identity_id,attempted_at)
  VALUES($1,$2,'out',$3,$4,$5,'Hi',1,$6,$7,now())`,[w.tenantId,randomUUID(),ada.phone,ada.partyId,ada.contactId,status,w.identityId]);
 await assert.rejects(insert('attempted'),code('23514','sms_consent'));
 await assert.rejects(insert('sent'),code('42501'));
 await w.consent(ada.contactId);
 await w.send({contactId:ada.contactId});
 await assert.rejects(w.q('DELETE FROM sms_messages'),code('42501'));
 await assert.rejects(w.q('DELETE FROM sms_consent_events'),code('42501'));
 await assert.rejects(w.q("UPDATE sms_messages SET body='changed'"),code('23514','sms_conflict'));
 await assert.rejects(w.q("UPDATE sms_messages SET status='attempted'"),code('23514','sms_conflict'));
 const stranger=await f.world({modules:['core']});
 assert.equal((await stranger.q('SELECT count(*)::int AS n FROM sms_messages'))[0].n,0);
 assert.equal((await stranger.q('SELECT count(*)::int AS n FROM sms_settings'))[0].n,0);

 await assert.rejects(w.q('SELECT public.wimblo_crm_import_assert_party_reversible($1,$2)',[w.tenantId,ada.partyId]));
 const copy=await w.person('Ada Copy'),contactId=await w.phone(copy,'+15550100009');
 await w.consent(contactId);
 await w.send({contactId});
 // The copy goes into Ada's record, which is kept.
 await w.merge(copy,ada.partyId);
 // Rows stay on the record they were written for and are read through the merged group.
 const merged=await w.as('staff',auth=>w.service.person({auth,partyId:ada.partyId}));
 assert.equal(merged.messages.length,2);
 assert.equal(merged.numbers.find(n=>n.contactId===contactId).allowed,true,'the other record\'s number still works');
 assert.equal((await w.run(()=>f.repository.listTimeline({tenantId:w.tenantId,subjectId:ada.partyId}))).items.filter(i=>i.kind==='text').length,2);
 assert.equal((await w.send({contactId})).status,'sent');
 // A reply to the merged number still belongs to the person.
 assert.equal((await w.send({phone:'+15550100009'})).partyId,ada.partyId);

 const audienceId=await w.audience();
 await w.as('owner',auth=>w.service.start({auth,body:{requestId:randomUUID(),name:'Later',audienceId,version:1,body:'Soon.',expectedCount:1}}));
 await w.inbound(ada.phone,'thanks');
 const kept=await backup(f,w.tenantId);
 for(const table of ['sms_settings','sms_consent_events','sms_campaigns','sms_messages'])assert.ok(kept.dump.tenantData[table]?.length,table+' is in the backup');
 await restoresEqual(kept);
});

test('Over HTTP: strict commands, signed provider posts, no session on the webhooks',async t=>{
 const outbox=[],root=fileURLToPath(new URL('../../',import.meta.url)),real=createTwilioProvider();
 const smsProvider={verify:real.verify,async send(message){outbox.push(message);return {sid:'SMhttp1'};}};
 const {origin,accounts}=await createProductionHarness(root,cleanup=>t.after(cleanup),{includeMarketing:true,includeStaff:true,smsProvider,clock:()=>new Date()});
 const context=async headers=>{const c=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:headers,maxRedirects:0});t.after(()=>c.dispose());return c;};
 const login=async({email,password,secret})=>{
  const c=await context({Origin:origin}),{challengeToken}=await (await c.post('/api/auth/login',{data:{email,password}})).json();
  const {csrfToken}=await (await c.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret)}})).json();
  const headers={Origin:origin,'x-csrf-token':csrfToken};
  return {get:path=>c.get(path),put:(path,data)=>c.put(path,{data,headers}),post:(path,data)=>c.post(path,{data,headers})};
 };
 const owner=await login(accounts.desktop.owner),staff=await login(accounts.desktop.staff),viewer=await login(accounts.desktop.viewer);
 const {settings:{version,brandingName,locale,defaultCurrency}}=await (await owner.get('/api/crm/settings')).json();
 const zoned=await owner.put('/api/crm/settings',{brandingName,locale,defaultCurrency,displayTimezone:'Europe/London',expectedVersion:version});
 assert.equal(zoned.status(),200,await zoned.text());
 const body=settingsBody({quietStart:0,quietEnd:0});
 assert.equal((await viewer.get('/api/texting/settings')).status(),403);
 assert.equal((await staff.put('/api/texting/settings',body)).status(),403);
 assert.equal((await owner.put('/api/texting/settings',{...body,extra:1})).status(),400);
 const saved=await owner.put('/api/texting/settings',body);
 assert.equal(saved.status(),200,await saved.text());
 const {inboundUrl}=await saved.json();

 const person=await (await owner.post('/api/crm/people',{firstName:'Ada',lastName:'Lee',displayName:'Ada Lee'})).json();
 const partyId=person.party.partyId;
 const added=await owner.post(`/api/crm/parties/${partyId}/contacts`,{type:'phone',value:'+1 555 010 0001',isPrimary:true});
 assert.ok(added.ok(),await added.text());
 const {numbers:[number]}=await (await staff.get(`/api/texting/people/${partyId}`)).json();
 assert.equal(number.reason,'unknown');
 assert.equal((await staff.post('/api/texting/consent',{contactId:number.contactId,action:'grant',reason:'Said yes'})).status(),200);
 assert.equal((await staff.post('/api/texting/messages',{requestId:randomUUID(),body:'Hi'})).status(),400);
 const sent=await staff.post('/api/texting/messages',{requestId:randomUUID(),contactId:number.contactId,body:'Hi Ada'});
 assert.equal(sent.status(),200,await sent.text());
 assert.equal(outbox.length,1);

 const provider=await context({});
 const form={AccountSid:SID,From:number.phone,To:FROM,Body:'STOP',MessageSid:'SMreply1'};
 const post=(url,signature)=>provider.post(new URL(url).pathname,{form,headers:{'x-twilio-signature':signature}});
 assert.equal((await post(inboundUrl,'wrong')).status(),403);
 const accepted=await post(inboundUrl,signatureFor(TOKEN,inboundUrl,form));
 assert.equal(accepted.status(),200);assert.match(accepted.headers()['content-type'],/text\/xml/);
 assert.match(await accepted.text(),/<Response><\/Response>/);
 assert.equal((await staff.post('/api/texting/messages',{requestId:randomUUID(),contactId:number.contactId,body:'Hi again'})).status(),409);
 assert.equal((await (await staff.get('/api/texting/inbox')).json()).conversations.length,1);

 // A flood of delivery reports, or of posts for another workspace, never takes the room a STOP needs.
 const flood=async path=>{let last;for(let n=0;n<=1200;n+=100)last=await Promise.all(Array.from({length:100},()=>provider.post(path,{form:{}})));return last.map(r=>r.status());};
 assert.ok((await flood('/sms-hooks/elsewhere/status/x')).includes(429));
 assert.ok((await flood('/sms-hooks/elsewhere/inbound')).includes(429));
 const stop={...form,MessageSid:'SMreply2'};
 assert.equal((await provider.post(new URL(inboundUrl).pathname,{form:stop,headers:{'x-twilio-signature':signatureFor(TOKEN,inboundUrl,stop)}})).status(),200);
});

test('Texting needs a time zone before it can be on',async t=>{
 const f=await mergeFixture(t),w=await workspace(f,{zone:null});
 await assert.rejects(w.save(),refused(409,/time zone/));
 const off=await w.save({enabled:false});
 assert.equal(off.timeZone,null);
 await w.setZone('America/New_York');
 assert.equal((await w.save({expectedVersion:1})).timeZone,'America/New_York');
});

test('A reply goes only to someone who still holds the number and may be texted',async t=>{
 const f=await mergeFixture(t),w=await workspace(f);
 await w.save();
 const thread=phone=>w.as('staff',auth=>w.service.thread({auth,body:{phone}}));
 // The person moved to another number.
 const ada=await w.agreed('Ada Lee','+15550100001');
 await w.inbound(ada.phone,'hello');
 await w.q('UPDATE contact_points SET normalized_value=$2,display_value=$2,version=version+1 WHERE contact_id=$1',[ada.contactId,'+15550100011']);
 await assert.rejects(w.send({phone:ada.phone}),refused(409,/no longer/));
 assert.deepEqual([(await thread(ada.phone)).allowed,(await thread(ada.phone)).reason],[false,'moved']);
 // The person is held, or has died.
 const bo=await w.agreed('Bo Kim','+15550100002');
 await w.inbound(bo.phone,'hello');
 await w.q('UPDATE people SET is_deceased=true WHERE party_id=$1',[bo.partyId]);
 await assert.rejects(w.send({phone:bo.phone}),refused(409,/not active/));
 assert.equal((await thread(bo.phone)).reason,'inactive');
 const di=await w.agreed('Di Poe','+15550100004');
 await w.inbound(di.phone,'hello');
 await w.q("INSERT INTO party_contact_holds(tenant_id,party_id,version,held,reason,actor_identity_id,request_id,request_sha256) VALUES($1,$2,1,true,'Asked us to stop',$3,$4,$5)",[w.tenantId,di.partyId,w.identityId,randomUUID(),'a'.repeat(64)]);
 await assert.rejects(w.send({phone:di.phone}),refused(409,/on hold/));
 assert.equal((await thread(di.phone)).reason,'held');
 // A number nobody had when it wrote in, then given to someone who has died.
 await w.inbound('+15550100003','START');
 assert.equal((await thread('+15550100003')).allowed,true);
 const cy=await w.someone('Cy Roe','(555) 010-0003');
 await w.q('UPDATE people SET is_deceased=true WHERE party_id=$1',[cy.partyId]);
 await assert.rejects(w.send({phone:'+15550100003'}),refused(409,/not active/));
 assert.equal((await thread('+15550100003')).allowed,false);
 assert.equal(w.outbox.length,0);
});

test('Only the person can undo their own STOP',async t=>{
 const f=await mergeFixture(t),w=await workspace(f);
 await w.save();
 const person=()=>w.as('staff',auth=>w.service.person({auth,partyId:ada.partyId}));
 const ada=await w.someone('Ada Lee','+15550100001');
 await w.consent(ada.contactId);
 await w.inbound(ada.phone,'STOP');
 assert.equal((await person()).numbers[0].stopped,true);
 await assert.rejects(w.consent(ada.contactId),refused(409,/START/));
 await assert.rejects(w.q(`INSERT INTO sms_consent_events(tenant_id,phone,version,action,source,reason,party_id,actor_identity_id)
  VALUES($1,$2,99,'grant','staff','x',$3,$4)`,[w.tenantId,ada.phone,ada.partyId,w.identityId]),code('23514','sms_stopped'));
 await w.consent(ada.contactId,'withdraw');
 await assert.rejects(w.consent(ada.contactId),refused(409,/START/));
 // The provider's own handling of START counts, whatever the person typed.
 await w.hooks.inbound(w.tenantId,w.signed(`/sms-hooks/${w.tenantId}/inbound`,{AccountSid:SID,From:ada.phone,Body:'please resume',OptOutType:'START',MessageSid:'SMresume'}));
 assert.equal((await person()).numbers[0].allowed,true);
 assert.equal((await person()).numbers[0].stopped,undefined);
 await w.consent(ada.contactId,'withdraw');await w.consent(ada.contactId);
 await w.hooks.inbound(w.tenantId,w.signed(`/sms-hooks/${w.tenantId}/inbound`,{AccountSid:SID,From:ada.phone,Body:'no more',OptOutType:'STOP',MessageSid:'SMoptout'}));
 assert.equal((await person()).numbers[0].stopped,true);
});

test('A signed STOP is still recorded after a token change or a disconnect',async t=>{
 const f=await mergeFixture(t),w=await workspace(f);
 await w.save();
 const inboundWith=(token,From,Body,MessageSid)=>{
  const path=`/sms-hooks/${w.tenantId}/inbound`,params={AccountSid:SID,From,To:FROM,Body,MessageSid};
  return w.hooks.inbound(w.tenantId,{params,signature:signatureFor(token,ORIGIN+path,params)});
 };
 const withdrawn=async()=>(await w.q("SELECT phone FROM sms_consent_events WHERE action='withdraw' ORDER BY phone")).map(row=>row.phone);
 await w.save({expectedVersion:1,authToken:'fixture-auth-token-1111'});
 assert.ok(await inboundWith(TOKEN,'+15550100001','STOP','SMa'));
 // The old token is honoured for opting out only.
 assert.equal(await inboundWith(TOKEN,'+15550100001','START','SMb'),null);
 await w.save({expectedVersion:2,authToken:undefined,enabled:false,accountSid:'',fromNumber:''});
 assert.ok(await inboundWith('fixture-auth-token-1111','+15550100002','stop','SMc'));
 assert.equal(await inboundWith('fixture-auth-token-9999','+15550100003','STOP','SMd'),null);
 assert.deepEqual(await withdrawn(),['+15550100001','+15550100002']);
 assert.equal((await w.messages()).length,2);
});

test('A restored workspace has texting off and nothing left to send',async t=>{
 const f=await mergeFixture(t),w=await workspace(f);
 await w.save();
 await w.agreed('Ada Lee','+15550100001');
 const audienceId=await w.audience();
 await w.as('owner',auth=>w.service.start({auth,body:{requestId:randomUUID(),name:'Later',audienceId,version:1,body:'Soon.',expectedCount:1}}));
 const kept=await backup(f,w.tenantId);
 assert.equal(kept.dump.tenantData.sms_settings[0].enabled,false);
 assert.deepEqual(kept.dump.tenantData.sms_messages.map(m=>[m.status,m.reason]),[['skipped','restored']]);
 assert.equal((await w.messages())[0].status,'queued','the live workspace is untouched');
 // An archive edited to send again is refused.
 await refusesDamaged(kept,data=>{data.sms_settings[0].enabled=true;},/cannot send texts/);
 await refusesDamaged(kept,data=>{Object.assign(data.sms_messages[0],{status:'queued',reason:null});},/cannot send texts/);
 await restoresEqual(kept);
});

test('The timeline pages through a page that ends on a text',async t=>{
 const f=await mergeFixture(t),w=await workspace(f);
 await w.save();
 const ada=await w.agreed('Ada Lee','+15550100001');
 await w.send({contactId:ada.contactId});await w.send({contactId:ada.contactId,body:'Second'});
 const items=[];let cursor=null;
 do{
  const page=await w.run(()=>f.repository.listTimeline({tenantId:w.tenantId,subjectId:ada.partyId,limit:1,cursor}));
  items.push(...page.items);cursor=page.nextCursor;
 }while(cursor);
 assert.equal(items.filter(item=>item.kind==='text').length,2);
});

test('A mistyped token or a new server key does not lose the STOPs of the account before',async t=>{
 const f=await mergeFixture(t),w=await workspace(f),other='AC'+'f'.repeat(32);
 const stop=(accountSid,token,MessageSid)=>{
  const path=`/sms-hooks/${w.tenantId}/inbound`,params={AccountSid:accountSid,From:'+15550100001',To:FROM,Body:'STOP',MessageSid};
  return w.hooks.inbound(w.tenantId,{params,signature:signatureFor(token,ORIGIN+path,params)});
 };
 await w.save();
 // Another account with a mistyped token, then corrected: the account before is still believed.
 await w.save({expectedVersion:1,accountSid:other,authToken:'fixture-auth-token-typo'});
 await w.save({expectedVersion:2,accountSid:other,authToken:'fixture-auth-token-1111'});
 assert.ok(await stop(SID,TOKEN,'SMa'));
 // Restored onto a server with a different key: the stored token cannot be opened, and is entered again.
 const unopenable=createSmsSecrets('22'.repeat(32)).seal(w.tenantId,'fixture-auth-token-1111');
 await w.q('UPDATE sms_settings SET token_cipher=$2,prior_account_sid=NULL,prior_token_cipher=NULL,actor_identity_id=$3 WHERE tenant_id=$1',[w.tenantId,unopenable,w.identityId]);
 assert.equal(await stop(other,'fixture-auth-token-1111','SMb'),null);
 await w.save({expectedVersion:3,accountSid:other,authToken:'fixture-auth-token-1111'});
 assert.ok(await stop(other,'fixture-auth-token-1111','SMc'));
});
