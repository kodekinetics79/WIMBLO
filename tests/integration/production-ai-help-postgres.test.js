// AI help (migration 110) against real PostgreSQL: the owner's setting and its audit, a monthly limit that parallel requests
// cannot pass, two tenants, what the application role may not change, and backup and restore.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createAiRepository} from '../../server/production/ai/aiRepository.js';
import {createAiService} from '../../server/production/ai/aiService.js';
import {createContactPermissionService} from '../../server/production/contactPermissionService.js';
import {PERSISTENCE_CODES as C} from '../../server/persistence/contract.js';
import {mergeFixture,backup,restoresEqual,pgCode} from './partyMergeFixture.js';

const since='2000-01-01T00:00:00.000Z';
const refused=(codes,label)=>error=>codes.includes(pgCode(error))||assert.fail(`${label}: ${pgCode(error)} ${error.message}`);

test('the setting, the monthly limit and the usage records stay inside their own workspace',async t=>{
 const f=await mergeFixture(t),a=await f.world({modules:['core']}),b=await f.world({modules:['core']});
 const repository=createAiRepository(f.deps);
 const admin=(sql,values=[])=>f.owner.withAdminSession(s=>s.query(sql,values)).then(result=>result.rows);
 const save=(w,over={})=>w.run(auth=>repository.saveSettings({tenantId:w.tenantId,actorIdentityId:w.identityId,auditSession:auth,enabled:true,monthlyLimit:3,expectedVersion:0,noticeVersion:1,...over}));
 const reserve=(w,over={})=>repository.reserve(w.tenantId,{actorIdentityId:w.identityId,feature:'help',ceiling:1000,since,...over});

 assert.deepEqual(await repository.settings(a.tenantId),{enabled:false,monthlyLimit:200,version:0,noticeVersion:null});
 assert.deepEqual(await reserve(a),{refused:'off'});
 assert.deepEqual(await save(a),{enabled:true,monthlyLimit:3,version:1});
 await assert.rejects(save(a),{code:C.CONFLICT});
 assert.deepEqual(await repository.settings(b.tenantId),{enabled:false,monthlyLimit:200,version:0,noticeVersion:null},'another workspace is unchanged');
 const [event]=await admin("SELECT details FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND action='ai.settings.changed'",[a.tenantId]);
 assert.deepEqual(event.details,{enabled:true,monthlyLimit:3,noticeVersion:1});

 const taken=await Promise.all(Array.from({length:10},()=>reserve(a)));
 assert.equal(taken.filter(row=>row.usageId).length,3,'parallel requests cannot pass the limit');
 assert.equal(taken.filter(row=>row.refused==='limit').length,7);
 const [first]=taken.filter(row=>row.usageId);
 await repository.finish(a.tenantId,first.usageId,{status:'failed',inputTokens:0,outputTokens:0});
 assert.equal(await repository.used(a.tenantId,since),2,'a failed request is not counted');
 const {usageId}=await reserve(a);
 await repository.finish(a.tenantId,usageId,{status:'done',inputTokens:40,outputTokens:7});
 assert.deepEqual(await reserve(a),{refused:'limit'});
 assert.deepEqual(await reserve(a,{ceiling:1}),{refused:'limit'},'the service ceiling also applies');
 const usage=await repository.usage(a.tenantId);
 assert.deepEqual([usage.months[0].requests,usage.months[0].inputUnits,usage.months[0].outputUnits],[3,40,7]);
 assert.deepEqual(usage.members,[{identityId:a.identityId,feature:'help',requests:3}]);
 assert.deepEqual(await repository.usage(b.tenantId),{months:[],members:[]});

 for(const table of ['ai_settings','ai_usage'])assert.deepEqual(await b.q(`SELECT * FROM ${table}`),[],table+' is hidden from another workspace');
 await assert.rejects(b.q("INSERT INTO ai_usage(tenant_id,usage_id,actor_identity_id,feature,status,created_at) VALUES($1,$2,$3,'help','started',now())",
  [a.tenantId,randomUUID(),a.identityId]),refused(['42501'],'writing into another workspace'));
 for(const sql of ["UPDATE ai_usage SET feature='email'",'UPDATE ai_usage SET created_at=now()','DELETE FROM ai_usage','DELETE FROM ai_settings'])
  await assert.rejects(a.q(sql),refused(['42501'],sql));
 const columns=(await admin("SELECT column_name FROM information_schema.columns WHERE table_name IN ('ai_usage','ai_settings') AND data_type IN ('text','jsonb','character varying') ORDER BY 1")).map(row=>row.column_name);
 assert.deepEqual(columns,['feature','status'],'no place to keep what was asked or answered');

 await restoresEqual(await backup(f,a.tenantId));
});

test('migration 110 asks for no grant on what already exists, and drafting obeys holds and deceased as the person asking',async t=>{
 const f=await mergeFixture(t);
 const admin=(sql,values=[])=>f.owner.withAdminSession(s=>s.query(sql,values)).then(result=>result.rows);
 // Between the migration committing and the grant step, the application role has nothing on the new tables.
 const [{grantee}]=await admin("SELECT DISTINCT grantee FROM information_schema.role_table_grants WHERE table_name='ai_usage' AND grantee LIKE 'mergerest_t_%'");
 await admin(`REVOKE ALL ON ai_settings,ai_usage FROM "${grantee}"`);
 const w=await f.world({modules:['core']});
 const kept=await w.person('Kept Person'),duplicate=await w.person('Kept Person'),held=await w.person('Held Person'),gone=await w.person('Gone Person');
 await w.merge(duplicate,kept);
 await assert.rejects(w.q('SELECT 1 FROM ai_usage'),refused(['42501'],'before the grant step'));
 await f.migrate();

 const permissions=createContactPermissionService({...f.deps,controlRepository:w.controlRepository});
 const sent=[];
 const service=createAiService({repository:createAiRepository(f.deps),moduleService:f.moduleService,contactPermissionService:permissions,
  model:{generate:async request=>{sent.push(request);return {status:'ok',text:'Draft',inputTokens:1,outputTokens:1};}},
  crmService:{getParty:input=>f.repository.getParty(input.tenantId,input.partyId),listTimeline:async()=>({items:[]}),listSubjectTasks:async()=>({tasks:[]})}});
 const ask=()=>({tenantId:w.tenantId,actorRole:'owner',actorIdentityId:w.identityId,auditSession:w.context()});
 await w.run(auth=>service.saveSettings({...ask(),auditSession:auth,enabled:true,monthlyLimit:10,expectedVersion:0,noticeVersion:2}));
 const draft=partyId=>w.run(auth=>service.draft({...ask(),auditSession:auth,partyId,kind:'thank_you'}));
 assert.equal((await draft(kept)).text,'Draft');
 assert.match(sent[0].input,/"firstName":"Merge"/);
 await w.run(auth=>permissions.setHold({auth,partyId:held,body:{requestId:randomUUID(),expectedVersion:0,held:true,reason:'Asked us to stop for now'}}));
 await assert.rejects(draft(held),{code:'AI_NO_CONTACT'});
 await w.q('UPDATE people SET is_deceased=true WHERE tenant_id=$1 AND party_id=$2',[w.tenantId,gone]);
 await assert.rejects(draft(gone),{code:'AI_NO_CONTACT'});
 // Withdrawn, then the address marked invalid: it reads as inactive, and the refusal still stands.
 const said=await w.person('Said No'),contactId=randomUUID();
 await w.q("INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value,is_primary) VALUES($1,$2,$3,'email',$4,$4,true)",[w.tenantId,contactId,said,'said.no@example.invalid']);
 const [shown]=(await w.run(auth=>permissions.read({auth,partyId:said}))).contacts;
 await w.run(auth=>permissions.decide({auth,contactId,body:{requestId:randomUUID(),expectedVersion:shown.version,contactVersion:shown.contactVersion,partyVersion:shown.partyVersion,action:'withdraw',reason:'Asked us to stop writing'}}));
 await w.q("UPDATE contact_points SET status='invalid',version=version+1 WHERE contact_id=$1",[contactId]);
 assert.equal((await w.run(auth=>permissions.read({auth,partyId:said}))).contacts[0].state,'inactive');
 await assert.rejects(draft(said),{code:'AI_NO_CONTACT'});
 assert.equal(sent.length,1);
 // Turning it off keeps the stored limit.
 assert.deepEqual(await w.run(auth=>service.saveSettings({...ask(),auditSession:auth,enabled:false,monthlyLimit:0,expectedVersion:1})),{enabled:false,monthlyLimit:10,version:2});
});
