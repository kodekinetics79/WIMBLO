// The public API and outgoing webhooks against real PostgreSQL, through the production app over HTTP:
// keys, every group of endpoints, what a key may not do, what gets queued and sent, and that the new tables
// keep workspaces apart and survive a merge and a backup.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {createProductionApp} from '../../server/production/app.js';
import {createApiKeys} from '../../server/production/publicApi/keys.js';
import {createWebhooks,BACKOFF,PAUSE_AFTER} from '../../server/production/publicApi/webhooks.js';
import {signatureFor} from '../../server/production/publicApi/outbound.js';
import {createMembershipService} from '../../server/production/membershipService.js';
import {PERSISTENCE_CODES as C} from '../../server/persistence/contract.js';
import {mergeFixture,backup} from './partyMergeFixture.js';
import {member} from './eventTicketFixture.js';

const derived=(secret,purpose)=>createHmac('sha256',secret).update(`wimblo/${purpose}/v1`).digest('base64url');
const SCOPES=['people.write','organisations.write','households.write','memberships.write','events.write','volunteers.write','pledges.write','gifts.read'];

async function setup(t){
 const f=await mergeFixture(t),sessionSecret=randomBytes(48).toString('hex');
 const config={processRole:'web',appOrigin:'https://app.example.invalid',cookieName:'wimblo_session',mfaEncryptionKey:randomBytes(32).toString('hex'),sessionSecret,
  network:{trustedProxyCidrs:['127.0.0.1/32']},limits:{dbPoolMax:4}};
 const clock={now:Date.now()},logged=[];
 const app=createProductionApp({config,controlPool:f.owner,tenantPool:f.tenantPool,clock:()=>new Date(clock.now),log:line=>logged.push(line)});
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 f.closing.push(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
 const base=`http://127.0.0.1:${server.address().port}`;
 const http=async(method,path,{key,body,headers={},idempotency}={})=>{
  const response=await fetch(base+path,{method,headers:{'X-Forwarded-Proto':'https',...(key?{Authorization:`Bearer ${key}`}:{}),...(body===undefined?{}:{'Content-Type':'application/json'}),
   ...(idempotency?{'Idempotency-Key':idempotency}:{}),...headers},body:body===undefined?undefined:typeof body==='string'?body:JSON.stringify(body)});
  return {status:response.status,headers:response.headers,body:await response.json().catch(()=>null)};
 };
 const keys=createApiKeys({...f.deps,secret:derived(sessionSecret,'api-key'),clock:()=>new Date(clock.now)});
 const sent=[],answers=[];
 const hooks=createWebhooks({...f.deps,secret:derived(sessionSecret,'webhook-signing'),
  sender:async message=>{sent.push(message);return answers.shift()??{ok:true,status:204};}});
 const admin=(sql,values=[])=>f.owner.withAdminSession(s=>s.query(sql,values)).then(result=>result.rows);
 const charity=async()=>{
  const w=await f.world({modules:['core','membership','events','volunteer']});
  const staff=async role=>w.context(await member(f,w,role),role);
  const makeKey=async(scopes=SCOPES,more={})=>(await w.run(auth=>keys.create({auth,body:{keyId:randomUUID(),name:'Integration',scopes,...more}}))).key;
  const post=(key,path,body,idempotency=randomUUID())=>http('POST',path,{key,body,idempotency});
  return {...w,staff,makeKey,post};
 };
 return {f,http,keys,hooks,sent,answers,admin,charity,clock,logged,sessionSecret};
}
const ok=(response,status=200)=>{assert.equal(response.status,status,JSON.stringify(response.body));return response.body.data;};
const refused=(response,status,code)=>{assert.equal(response.status,status,JSON.stringify(response.body));if(code)assert.equal(response.body.code,code,JSON.stringify(response.body));return response.body;};

test('a key is made by an owner or administrator, shown once, stored as a hash, and stops working when it should',async t=>{
 const {http,keys,admin,charity}=await setup(t),a=await charity();
 for(const role of ['staff','viewer']){const auth=await a.staff(role);await assert.rejects(async()=>a.run(x=>keys.create({auth:x,body:{keyId:randomUUID(),name:'No',scopes:['people.read']}}),auth),{code:C.ISOLATION},role);}
 const keyId=randomUUID(),made=await a.run(auth=>keys.create({auth,body:{keyId,name:'Reader',scopes:['people.read'],expiresInDays:30}}));
 assert.match(made.key,/^wmk1\./);
 const [row]=await a.q('SELECT * FROM crm_api_keys WHERE key_id=$1',[keyId]);
 assert.match(row.key_hash,/^[0-9a-f]{64}$/);
 assert.equal(JSON.stringify(row).includes(made.key.split('.')[3]),false);
 await assert.rejects(async()=>a.run(auth=>keys.create({auth,body:{keyId,name:'Reader',scopes:['people.read']}})),{code:C.CONFLICT},'asking again never shows it again');
 ok({status:(await http('GET','/api/v1/people',{key:made.key})).status,body:{data:0}});
 const listed=await a.run(auth=>keys.list({auth}));
 assert.equal(listed.keys[0].requests30Days,1);assert.ok(listed.keys[0].lastUsedAt);
 assert.equal(JSON.stringify(listed).includes(made.key),false);
 const [audit]=await admin("SELECT count(*)::int n FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND action='api.key_created'",[a.tenantId]);
 assert.equal(audit.n,1);

 for(const bad of ['nonsense',made.key.slice(0,-2)+'xx',made.key.replace(a.tenantId,randomUUID())])refused(await http('GET','/api/v1/people',{key:bad}),401,'INVALID_CREDENTIAL');
 refused(await http('GET','/api/v1/people'),401);
 refused(await http('GET','/api/v1/people',{key:made.key,headers:{Cookie:'wimblo_session=x'}}),401);

 await a.q("UPDATE crm_api_keys SET expires_at=now()-interval '1 second',created_at=now()-interval '1 day' WHERE key_id=$1",[keyId]);
 refused(await http('GET','/api/v1/people',{key:made.key}),401);
 const second=await a.makeKey(['people.read']);
 await admin("UPDATE wimblo_platform.memberships SET role='staff' WHERE tenant_id=$1 AND identity_id=$2",[a.tenantId,a.identityId]);
 refused(await http('GET','/api/v1/people',{key:second}),401,'INVALID_CREDENTIAL');
 await admin("UPDATE wimblo_platform.memberships SET role='owner' WHERE tenant_id=$1 AND identity_id=$2",[a.tenantId,a.identityId]);
 const version=(await admin('SELECT version FROM wimblo_platform.memberships WHERE tenant_id=$1 AND identity_id=$2',[a.tenantId,a.identityId]))[0].version;
 const owner=a.context(a.identityId,'owner',version),[{key_id:secondId}]=await a.q('SELECT key_id FROM crm_api_keys WHERE tenant_id=$1 AND key_id<>$2',[a.tenantId,keyId]);
 await a.run(auth=>keys.revoke({auth,keyId:secondId}),owner);
 refused(await http('GET','/api/v1/people',{key:second}),401);
 assert.equal((await a.q('SELECT key_hash FROM crm_api_keys WHERE key_id=$1',[secondId]))[0].key_hash,null);
 refused(await http('GET','/api/crm/api-keys'),401);
 refused(await http('POST','/api/crm/webhooks',{body:{}}),401);
});

test('people and organisations are listed, read, added and corrected, with the same duplicate rules',async t=>{
 const {http,charity,admin}=await setup(t),a=await charity(),key=await a.makeKey();
 const id=randomUUID(),input={firstName:'Ada',lastName:'Okafor',email:'ada@example.invalid',phone:'+44 20 7946 0000',birthDate:'1990-02-03'};
 const created=ok(await a.post(key,'/api/v1/people',input,id),201);
 assert.equal(created.id,id);assert.equal(created.displayName,'Ada Okafor');assert.equal(created.birthDate,'1990-02-03');
 assert.deepEqual(created.contacts.map(c=>[c.type,c.value,c.primary]),[['email','ada@example.invalid',true],['phone','+44 20 7946 0000',true]]);
 assert.equal(ok(await a.post(key,'/api/v1/people',input,id),201).id,id,'a retry returns the same record');
 assert.equal((await admin('SELECT count(*)::int n FROM parties WHERE tenant_id=$1',[a.tenantId]))[0].n,1);
 const duplicate=refused(await a.post(key,'/api/v1/people',{firstName:'Bo',lastName:'Lee',email:'ADA@example.invalid'}),409,'CONFLICT_REFUSED');
 assert.equal(JSON.stringify(duplicate).includes('ada@'),false);
 refused(await a.post(key,'/api/v1/people',{firstName:'Ada',lastName:'Okafor'}),409);
 refused(await http('POST','/api/v1/people',{key,body:input}),400,'IDEMPOTENCY_KEY_REQUIRED');
 const bad=refused(await a.post(key,'/api/v1/people',{firstName:'',lastName:'X',nickname:'secret value'}),400,'INVALID_INPUT');
 assert.deepEqual(bad.fields.sort(),['firstName','nickname']);assert.equal(JSON.stringify(bad).includes('secret value'),false);
 refused(await http('POST','/api/v1/people',{key,body:'{',idempotency:randomUUID()}),400);

 const second=ok(await a.post(key,'/api/v1/people',{firstName:'Bo',lastName:'Lee'}),201);
 const first=await http('GET','/api/v1/people?limit=1',{key});
 assert.equal(first.body.data.length,1);assert.ok(first.body.nextCursor);
 const next=await http('GET',`/api/v1/people?limit=1&cursor=${encodeURIComponent(first.body.nextCursor)}`,{key});
 assert.equal(next.body.nextCursor,null);
 assert.deepEqual([first.body.data[0].id,next.body.data[0].id].sort(),[id,second.id].sort());
 refused(await http('GET',`/api/v1/people?cursor=${encodeURIComponent(first.body.nextCursor.slice(0,-3))}`,{key}),400);
 refused(await http('GET',`/api/v1/organisations?cursor=${encodeURIComponent(first.body.nextCursor)}`,{key}),400);
 refused(await http('GET','/api/v1/people?email=ada%40example.invalid',{key}),400);
 refused(await http('GET','/api/v1/people/not-an-id',{key}),404);
 refused(await http('GET',`/api/v1/people/${randomUUID()}`,{key}),404);

 const changed=ok(await http('PATCH',`/api/v1/people/${id}`,{key,body:{expectedVersion:created.version,reason:'Correcting the preferred name',changes:{preferredName:'Addie'}}}));
 assert.equal(changed.preferredName,'Addie');
 refused(await http('PATCH',`/api/v1/people/${id}`,{key,body:{expectedVersion:created.version,reason:'Correcting the preferred name',changes:{preferredName:'Old'}}}),409);
 const contactId=randomUUID(),more=ok(await a.post(key,`/api/v1/people/${id}/contacts`,{type:'email',value:'addie@example.invalid'},contactId),201);
 const contact=more.contacts.find(c=>c.id===contactId);
 assert.ok(contact);
 assert.equal(ok(await a.post(key,`/api/v1/people/${id}/contacts`,{type:'email',value:'addie@example.invalid'},contactId),201).contacts.length,3);
 refused(await a.post(key,`/api/v1/people/${second.id}/contacts`,{type:'email',value:'addie@example.invalid'}),409);
 const retired=ok(await http('PATCH',`/api/v1/people/${id}/contacts/${contactId}`,{key,body:{action:'retire',expectedVersion:contact.version,reason:'The address bounces now'}}));
 assert.equal(retired.contacts.find(c=>c.id===contactId).status,'retired');
 refused(await http('PATCH',`/api/v1/people/${second.id}/contacts/${contactId}`,{key,body:{action:'restore',expectedVersion:2,reason:'Someone else has this one'}}),404);

 const organisation=ok(await a.post(key,'/api/v1/organisations',{displayName:'Harbour Trust',domain:'harbour.example'}),201);
 assert.equal(organisation.legalName,'Harbour Trust');
 refused(await a.post(key,'/api/v1/organisations',{displayName:'harbour trust'}),409);
 refused(await http('GET',`/api/v1/people/${organisation.id}`,{key}),404);
 assert.equal(ok({status:200,body:{data:(await http('GET','/api/v1/organisations',{key})).body.data}}).length,1);
 ok(await http('PATCH',`/api/v1/organisations/${organisation.id}`,{key,body:{expectedVersion:organisation.version,reason:'Registered under a new name',changes:{legalName:'Harbour Trust Ltd'}}}));
 assert.equal((await http('GET',`/api/v1/people?updatedAfter=${encodeURIComponent(new Date(Date.now()+60000).toISOString())}`,{key})).body.data.length,0);
});

test('households, memberships, events, volunteers, pledges and gifts',async t=>{
 const {f,http,charity}=await setup(t),a=await charity(),key=await a.makeKey();
 const one=ok(await a.post(key,'/api/v1/people',{firstName:'Ada',lastName:'Okafor'}),201);
 const two=ok(await a.post(key,'/api/v1/people',{firstName:'Bo',lastName:'Lee'}),201);
 const list=async path=>{const response=await http('GET',path,{key});assert.equal(response.status,200,path+JSON.stringify(response.body));return response.body;};

 const householdId=randomUUID();
 ok(await a.post(key,'/api/v1/households',{partyId:one.id,name:'Okafor home',salutation:'Dear Ada and Bo'},householdId),201);
 const home=ok(await http('GET',`/api/v1/households/${householdId}`,{key})).household;
 ok(await http('POST',`/api/v1/households/${householdId}/members`,{key,body:{partyId:two.id,expectedVersion:home.version}}));
 ok(await http('PATCH',`/api/v1/households/${householdId}`,{key,body:{name:'Lee and Okafor',salutation:'Dear both',expectedVersion:home.version+1}}));
 ok(await http('POST',`/api/v1/households/${householdId}/members/${two.id}/end`,{key,body:{expectedVersion:home.version+2}}));
 assert.equal((await list('/api/v1/households')).data[0].name,'Lee and Okafor');

 const plans=createMembershipService({...f.deps,crmRepository:f.repository}),planId=randomUUID();
 await a.run(auth=>plans.savePlan({auth,body:{requestId:planId,expectedVersion:0,name:'Friend',description:'',active:true,graceDays:0}}));
 const [plan]=(await list('/api/v1/membership-plans')).data;
 const enrol={planId:plan.planId,partyId:one.id,planVersion:plan.version,partyVersion:(await http('GET',`/api/v1/people/${one.id}`,{key})).body.data.version,startsOn:'2026-01-01',endsOn:'2026-12-31',reason:'Joined at the desk'};
 refused(await a.post(key,'/api/v1/memberships',{...enrol,endsOn:'2025-01-01'}),400);
 const requestId=randomUUID(),enrolled=ok(await a.post(key,'/api/v1/memberships',enrol,requestId),201);
 assert.deepEqual(ok(await a.post(key,'/api/v1/memberships',enrol,requestId),201),{...enrolled,replayed:true});
 assert.equal((await list('/api/v1/memberships')).data.length,1);
 ok(await http('GET',`/api/v1/memberships/${enrolled.enrollmentId}`,{key}));
 ok(await a.post(key,`/api/v1/memberships/${enrolled.enrollmentId}/cancel`,{expectedVersion:enrolled.version,reason:'Moved away'}));

 const eventId=ok(await a.post(key,'/api/v1/events',{name:'Spring supper',location:'Hall',startsAt:'2027-03-01T18:00:00Z',endsAt:'2027-03-01T21:00:00Z',capacity:10,ticketTypes:[{name:'Free',capacity:10}]}),201).eventId;
 const event=ok(await http('GET',`/api/v1/events/${eventId}`,{key}));
 assert.deepEqual(['online','publicPage','history'].filter(k=>k in event),[]);
 ok(await a.post(key,`/api/v1/events/${eventId}/registrations`,{partyId:two.id,ticketTypeId:event.ticketTypes[0].ticketTypeId}),201);
 const registration=(ok(await http('GET',`/api/v1/events/${eventId}`,{key})).registrations)[0];
 ok(await a.post(key,`/api/v1/events/${eventId}/registrations/${registration.registrationId}/check-in`,{expectedVersion:registration.version}));
 assert.equal((await list('/api/v1/events?limit=1')).data.length,1);

 const opportunityId=ok(await a.post(key,'/api/v1/volunteer-opportunities',{name:'Kitchen',description:'Help cook',location:'Hall'}),201).opportunityId;
 ok(await a.post(key,`/api/v1/volunteer-opportunities/${opportunityId}/shifts`,{name:'Evening',startsAt:'2027-03-01T17:00:00Z',endsAt:'2027-03-01T20:00:00Z',capacity:3}),201);
 const [shift]=(await list(`/api/v1/volunteer-opportunities/${opportunityId}/shifts`)).data;
 const shiftPath=`/api/v1/volunteer-opportunities/${opportunityId}/shifts/${shift.shiftId}/signups`;
 ok(await a.post(key,shiftPath,{partyId:one.id}),201);
 const [signup]=(await list(shiftPath)).data;
 ok(await a.post(key,`${shiftPath}/${signup.signupId}/cancel`,{expectedVersion:signup.version,reason:'Cannot make it'}));
 assert.equal((await list('/api/v1/volunteer-opportunities')).data.length,1);
 ok(await http('GET',`/api/v1/volunteer-opportunities/${opportunityId}`,{key}));

 await a.q("INSERT INTO fundraising_settings(tenant_id,base_currency) VALUES($1,'USD')",[a.tenantId]);
 const pledgeId=randomUUID(),pledge={partyId:one.id,name:'Roof',amountCents:120000,startDate:'2027-01-01',installments:12,frequency:'monthly'};
 const made=ok(await a.post(key,'/api/v1/pledges',pledge,pledgeId),201).pledge;
 assert.equal(ok(await a.post(key,'/api/v1/pledges',pledge,pledgeId),201).pledge.pledgeId,pledgeId);
 ok(await http('PATCH',`/api/v1/pledges/${pledgeId}`,{key,body:{expectedVersion:made.version,name:'Roof fund'}}));
 assert.equal((await list('/api/v1/pledges')).data.length,1);
 ok(await http('GET',`/api/v1/pledges/${pledgeId}`,{key}));
 assert.deepEqual((await list(`/api/v1/gifts?partyId=${one.id}`)).data,[]);
 refused(await a.post(key,'/api/v1/gifts',{partyId:one.id,amountCents:100}),404);
});

test('a key reaches only what its scopes, the function switches, the modules and its own workspace allow',async t=>{
 const {http,charity,admin,logged}=await setup(t),a=await charity(),b=await charity(),c=await charity();
 const reader=await a.makeKey(['people.read']),writer=await a.makeKey(['people.write']),other=await b.makeKey();
 const person=ok(await a.post(writer,'/api/v1/people',{firstName:'Ada',lastName:'Okafor',email:'private@example.invalid'}),201);
 assert.equal((await http('GET','/api/v1/people',{key:writer})).status,200,'a write scope also reads');
 const denied=refused(await a.post(reader,'/api/v1/people',{firstName:'No',lastName:'Way'}),403,'INSUFFICIENT_SCOPE');
 assert.equal(denied.scope,'people.write');
 refused(await http('GET','/api/v1/gifts',{key:writer}),403,'INSUFFICIENT_SCOPE');
 refused(await http('GET',`/api/v1/people/${person.id}`,{key:other}),404);
 assert.equal((await http('GET','/api/v1/people',{key:other})).body.data.length,0);

 const mode=(key,value,world=a)=>admin(`INSERT INTO wimblo_platform.tenant_function_controls(tenant_id,function_key,mode,updated_by) VALUES($1,$2,$3,$4)
  ON CONFLICT (tenant_id,function_key) DO UPDATE SET mode=EXCLUDED.mode`,[world.tenantId,key,value,world.identityId]);
 await mode('core.records','read_only');
 assert.equal((await http('GET','/api/v1/people',{key:writer})).status,200);
 refused(await a.post(writer,'/api/v1/people',{firstName:'No',lastName:'Way'}),403,'FUNCTION_READ_ONLY');
 await mode('core.records','off');
 refused(await http('GET','/api/v1/people',{key:writer}),403,'FUNCTION_OFF');
 const closed=await c.makeKey(['people.read']);
 assert.equal((await http('GET','/api/v1/people',{key:closed})).status,200);
 await mode('core.connections','off',c);
 refused(await http('GET','/api/v1/people',{key:closed}),403,'FUNCTION_OFF');
 const eventsKey=await a.makeKey(['events.write']);
 await admin("UPDATE wimblo_platform.tenant_modules SET state='suspended' WHERE tenant_id=$1 AND module_key='events'",[a.tenantId]);
 assert.equal((await http('GET','/api/v1/events',{key:eventsKey})).status,200,'a suspended module can still be read, as on screen');
 refused(await a.post(eventsKey,'/api/v1/events',{name:'No',location:'Hall',startsAt:'2027-03-01T18:00:00Z',endsAt:'2027-03-01T21:00:00Z',capacity:1,ticketTypes:[{name:'Free',capacity:1}]}),403,'MODULE_UNAVAILABLE');

 const second=await b.makeKey(['people.read']);
 const rows=await a.q('SELECT method,route,status FROM crm_api_requests WHERE tenant_id=$1',[a.tenantId]);
 assert.ok(rows.length>=6);
 assert.equal(rows.some(row=>row.route.includes(person.id)),false);
 assert.ok(rows.every(row=>row.route.startsWith('/api/v1/')));
 assert.equal(JSON.stringify(logged).includes('private@'),false);
 assert.equal(JSON.stringify(logged).includes(writer),false);

 let last;
 for(let n=0;n<121;n++)last=await http('GET',`/api/v1/people/${randomUUID()}`,{key:other});
 refused(last,429,'RATE_LIMITED');assert.ok(last.headers.get('retry-after'));
 assert.equal((await http('GET','/api/v1/people',{key:second})).status,200,'one busy key does not stop another');
 const document=await http('GET','/api/v1/openapi.json');
 assert.equal(document.body.openapi,'3.1.0');
});

test('webhooks are queued with the change, signed, retried, paused, and controlled only by owners',async t=>{
 const {hooks,sent,answers,admin,charity}=await setup(t),a=await charity(),b=await charity();
 const hook=(world,id,events,url='https://hooks.example.org/wimblo')=>world.run(auth=>hooks.create({auth,body:{webhookId:id,url,events}}));
 const staff=await a.staff('staff');
 await assert.rejects(async()=>a.run(auth=>hooks.create({auth,body:{webhookId:randomUUID(),url:'https://hooks.example.org/x',events:['person.created']}}),staff),{code:C.ISOLATION});
 for(const url of ['http://hooks.example.org/x','https://127.0.0.1/x','https://localhost/x','https://169.254.169.254/latest','https://[::1]/x'])
  await assert.rejects(async()=>hook(a,randomUUID(),['person.created'],url),{code:C.CONFLICT},url);
 const id=randomUUID(),{secret}=await hook(a,id,['person.created','person.updated','household.changed']);
 assert.match(secret,/^whsec_/);
 const queued=()=>a.q('SELECT * FROM crm_webhook_deliveries WHERE tenant_id=$1 ORDER BY created_at,delivery_id',[a.tenantId]);

 await assert.rejects(()=>a.tx(async s=>{await s.query(`INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'person','Rolled back')`,[a.tenantId,randomUUID()]);throw new Error('stop');}));
 assert.equal((await queued()).length,0,'nothing is sent for a change that did not happen');
 const partyId=await a.person('Ada Okafor');
 await b.person('Another workspace');
 const rows=await queued();
 assert.deepEqual(rows.map(r=>[r.event_type,r.subject_id,r.status]),[['person.created',partyId,'pending']]);
 assert.equal((await b.q('SELECT count(*)::int n FROM crm_webhook_deliveries WHERE tenant_id=$1',[b.tenantId]))[0].n,0);

 assert.equal(await hooks.dispatchDue(a.tenantId),1);
 const [message]=sent;
 assert.equal(message.url,'https://hooks.example.org/wimblo');
 const body=JSON.parse(message.body);
 assert.deepEqual([body.type,body.workspaceId,body.data.id],['person.created',a.tenantId,partyId]);
 assert.equal(message.body.includes('Okafor'),false,'a webhook carries IDs, not personal details');
 const time=Number(/^t=(\d+),/.exec(message.headers['Wimblo-Signature'])[1]);
 assert.equal(message.headers['Wimblo-Signature'],signatureFor(secret,message.body,time));
 assert.equal((await queued())[0].status,'delivered');
 assert.equal(await hooks.dispatchDue(a.tenantId),0);

 const webhook=async()=>(await a.run(auth=>hooks.list({auth}))).webhooks[0];
 const change=async(action,more={})=>a.run(async auth=>hooks.change({auth,webhookId:id,body:{action,expectedVersion:(await webhook()).version,...more}}));
 const rotated=await change('rotate');
 assert.notEqual(rotated.secret,secret);
 await change('test');
 answers.push({ok:false,status:500,code:'HTTP_STATUS'});
 await hooks.dispatchDue(a.tenantId);
 let ping=(await queued()).find(r=>r.event_type==='ping');
 assert.deepEqual([ping.status,ping.attempts,ping.response_status,ping.error_code],['pending',1,500,'HTTP_STATUS']);
 assert.equal(await hooks.dispatchDue(a.tenantId),0,'it waits before trying again');
 for(let attempt=2;attempt<=BACKOFF.length+1;attempt++){
  await a.q('UPDATE crm_webhook_deliveries SET next_at=now() WHERE delivery_id=$1',[ping.delivery_id]);
  answers.push({ok:false,code:'NETWORK'});
  assert.equal(await hooks.dispatchDue(a.tenantId),1);
 }
 ping=(await queued()).find(r=>r.event_type==='ping');
 assert.deepEqual([ping.status,ping.attempts,ping.next_at],['failed',BACKOFF.length+1,null]);
 await a.q('UPDATE crm_webhooks SET consecutive_failures=$2 WHERE webhook_id=$1',[id,PAUSE_AFTER-1]);
 await a.run(auth=>hooks.retry({auth,webhookId:id,deliveryId:ping.delivery_id}));
 answers.push({ok:false,code:'NETWORK'});
 await hooks.dispatchDue(a.tenantId);
 assert.equal((await webhook()).enabled,false,'a dead address is turned off');
 assert.equal(await hooks.dispatchDue(a.tenantId),0);
 await a.person('While off');
 assert.equal((await queued()).filter(r=>r.event_type==='person.created').length,1,'nothing is queued while it is off');
 await change('enable');
 assert.equal((await webhook()).consecutiveFailures,0);
 assert.ok((await a.run(auth=>hooks.deliveries({auth,webhookId:id}))).deliveries.length>=2);
 await assert.rejects(async()=>b.run(auth=>hooks.deliveries({auth,webhookId:id})),{code:C.NOT_FOUND});
 await change('remove');
 assert.equal((await queued()).some(r=>r.status==='pending'),false);
 assert.equal((await a.run(auth=>hooks.list({auth}))).webhooks.length,0);
});

test('keys and webhooks follow a merge, and come back from a backup unable to act until turned on again',async t=>{
 const {f,keys,hooks,charity,admin}=await setup(t),a=await charity();
 const id=randomUUID();
 await a.run(auth=>keys.create({auth,body:{keyId:randomUUID(),name:'Sync',scopes:['people.write']}}));
 await a.run(auth=>hooks.create({auth,body:{webhookId:id,url:'https://hooks.example.org/w',events:['person.created','person.updated']}}));
 const survivor=await a.person('Keep Me'),other=await a.person('Fold Me');
 await a.merge(survivor,other);
 const made=await backup(f,a.tenantId);
 await made.target.importTenant(made.dump);
 const out=await made.target.exportTenant();
 assert.deepEqual(out.tenantData.crm_api_keys.map(k=>[k.name,k.key_hash]),[['Sync',null]]);
 assert.deepEqual(out.tenantData.crm_webhooks.map(w=>w.enabled),[false]);
 assert.equal(out.tenantData.crm_webhook_deliveries.some(d=>d.status==='pending'),false);
 assert.equal((await a.q('SELECT count(*)::int n FROM crm_webhooks WHERE enabled'))[0].n,1,'the source workspace is untouched');
});
