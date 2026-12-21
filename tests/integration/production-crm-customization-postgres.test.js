import test from 'node:test';
import assert from 'node:assert/strict';
import {request as httpsRequest} from 'node:https';
import {fileURLToPath} from 'node:url';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const base='/api/crm';

function client(origin){
 // Restrict the harness-generated self-signed certificate to its loopback listener.
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const call=(method,route,headers={},body)=>new Promise((resolve,reject)=>{
  const request=httpsRequest(origin+route,{method,rejectUnauthorized:false,
   headers:{Origin:origin,'Content-Type':'application/json',...headers}},res=>{
   let raw='';
   res.setEncoding('utf8');
   res.on('data',data=>{raw+=data;});
   res.on('end',()=>{
    try{resolve({status:res.statusCode,data:JSON.parse(raw),cookie:res.headers['set-cookie']?.[0]?.split(';')[0]});}
    catch{reject(new Error('Expected JSON from '+route+' with HTTP '+res.statusCode));}
   });
  });
  request.on('error',reject);
  request.end(body?JSON.stringify(body):undefined);
 });
 const login=async({email,password,secret})=>{
  const challenge=await call('POST','/api/auth/login',{},{email,password});
  assert.equal(challenge.data.mfaRequired,true);
  const result=await call('POST','/api/auth/mfa/verify',{},{challengeToken:challenge.data.challengeToken,code:totp(secret)});
  assert.equal(result.status,200);
  return {Cookie:result.cookie,'X-CSRF-Token':result.data.csrfToken};
 };
 return {call,login};
}

test('Core customization enforces typed profiles, private views and reviewed bulk edits over HTTPS',async t=>{
 const {origin,accounts,grantMembership,tenantPool,database}=await createProductionHarness(root,cleanup=>t.after(cleanup));
 const {call,login}=client(origin);
 const {desktop,mobile}=accounts;
 const {tenantId}=desktop;
 const owner=await login(desktop.owner);
 const viewer=await login(desktop.viewer);
 const foreign=await login(mobile.owner);
 const get=(path,headers=owner)=>call('GET',base+path,headers);
 const post=(path,body,headers=owner)=>call('POST',base+path,headers,body);
 const profilePath=id=>'/parties/'+id+'/profile';
 const save=(id,body,headers=owner)=>call('PUT',base+profilePath(id),headers,body);
 const data=async(response,status=200)=>{
  const res=await response;
  assert.equal(res.status,status,JSON.stringify({expected:status,actual:res.status,code:res.data.code}));
  return res.data;
 };
 const query=(sql,values=[],tenant=tenantId)=>tenantPool.withTenantSession(tenant,async s=>(await s.query(sql,values)).rows);
 const audit=action=>query(`SELECT actor_identity_id,target_type,target_id,details FROM wimblo_platform.sensitive_audit
  WHERE tenant_id=$1 AND action=$2 ORDER BY audit_id`,[tenantId,action]);

 await t.test('empty field list requires a real authenticated tenant, and creation requires elevated permission and CSRF',async()=>{
  assert.deepEqual(await data(get('/fields',viewer)),{fields:[]});
  const field={label:'Preferred branch',fieldType:'text'};
  await data(post('/fields',field,viewer),403);
  await data(post('/fields',field,{Cookie:owner.Cookie}),403);
  await data(post('/fields',{...field,tenantId:mobile.tenantId}),400);
  assert.deepEqual(await data(get('/fields')),{fields:[]});
 });

 const createPerson=async(firstName,headers=owner)=>(await data(post('/people',{
  firstName,lastName:'Fixture',displayName:firstName+' Fixture'
 },headers),201)).party;
 const first=await createPerson('Amber');
 const second=await createPerson('Birch');
 const third=(await data(post('/organizations',{displayName:'Cedar Group',legalName:'Cedar Group'}),201)).party;
 const outside=await createPerson('Outside',foreign);
 const staffLogin=await login(mobile.viewer);
 const membership=await grantMembership({tenantId,identityId:mobile.viewer.identityId,role:'staff'});
 const switched=await call('POST','/api/auth/tenant',staffLogin,{membershipId:membership.membershipId});
 assert.equal(switched.status,200);
 assert.equal(switched.data.tenantId,tenantId);
 const staff={Cookie:switched.cookie,'X-CSRF-Token':switched.data.csrfToken};
 const empty={fieldValues:{},tags:[],lists:[]};
 const profile=async(id,headers)=>(await data(get(profilePath(id),headers))).profile;
 const edit=async(id,changes,headers=owner)=>{
  const {fieldValues,tags,lists,version}=await profile(id,headers);
  return (await data(save(id,{expectedVersion:version,fieldValues,tags,lists,...changes},headers))).profile;
 };
 const definitions={text:'Preferred branch',number:'Hours',date:'Review day',boolean:'Available'};
 const ids={};
 await t.test('typed fields stay tenant-bound and duplicate labels never create duplicate history',async()=>{
  await data(post('/fields',{label:'Restricted',fieldType:'text'},staff),403);
  await data(post('/fields',{label:'Unsupported',fieldType:'object'}),400);
  await data(post('/fields',{label:'x'.repeat(81),fieldType:'text'}),400);
  for(const [fieldType,label] of Object.entries(definitions)){
   const {field}=await data(post('/fields',{label,fieldType}),201);
   assert.equal(field.fieldType,fieldType);
   assert.equal(field.label,label);
   assert.equal(field.version,1);
   ids[fieldType]=field.fieldId;
  }
  await data(post('/fields',{label:'  HOURS  ',fieldType:'number'}),409);
  const listed=await data(get('/fields',viewer));
  assert.deepEqual(listed.fields.map(f=>f.fieldId).sort(),Object.values(ids).sort());
  assert.deepEqual(await data(get('/fields',foreign)),{fields:[]});
  const history=await audit('crm.field.created');
  assert.equal(history.length,4);
  assert.deepEqual(history.map(e=>e.target_id).sort(),Object.values(ids).sort());
  assert.ok(history.every(e=>e.actor_identity_id===desktop.owner.identityId&&e.target_type==='crm_field'));
 });
 await t.test('profile validation rejects wrong types, non-calendar dates, duplicate labels and foreign references atomically',async()=>{
  const initial={partyId:first.partyId,...empty,version:0};
  assert.deepEqual(await profile(first.partyId,viewer),initial);
  const {field:outsideField}=await data(post('/fields',{label:'Hours',fieldType:'number'},foreign),201);
  const update={...empty,expectedVersion:0};
  await data(save(first.partyId,update),400);
  await data(save(first.partyId,{...update,tags:['Viewer edit']},viewer),403);
  await data(get(profilePath(first.partyId),foreign),404);
  await data(save(outside.partyId,{...update,tags:['Outside edit']}),404);
  for(const [key,value] of [[ids.text,1],[ids.number,'7'],[ids.date,'2027-02-29'],[ids.boolean,'false'],[outsideField.fieldId,1]]){
   await data(save(first.partyId,{...update,fieldValues:{[key]:value}}),400);
  }
  for(const key of ['tags','lists']){
   for(const values of [['One',' one '],[' '],['x'.repeat(81)],Array.from({length:51},(_,i)=>String(i))]){
    await data(save(first.partyId,{...update,[key]:values}),400);
   }
  }
  assert.deepEqual(await profile(first.partyId),initial);
  assert.equal((await audit('crm.profile.updated')).length,0);
 });
 await t.test('staff save typed values including zero and false, and concurrent edits have one winner',async()=>{
  const fieldValues={[ids.text]:'Central desk',[ids.number]:0,[ids.date]:'2028-02-29',[ids.boolean]:false};
  const partyId=first.partyId;
  const written=await edit(partyId,{fieldValues,tags:['North'],lists:['Spring']},staff);
  assert.deepEqual(written,{partyId,fieldValues,tags:['North'],lists:['Spring'],version:1});
  assert.deepEqual(await profile(partyId,viewer),written);
  const results=await Promise.all(['Summer','Autumn'].map(list=>save(partyId,{fieldValues,tags:written.tags,lists:[list],expectedVersion:1})));
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
  const winner=results.find(r=>r.status===200).data.profile;
  assert.equal(winner.version,2);
  assert.deepEqual(winner.fieldValues,fieldValues);
  assert.deepEqual(await profile(partyId),winner);
  const read='SELECT field_values,tags,lists,version FROM crm_party_profiles WHERE party_id=$1';
  assert.deepEqual(await query(read,[partyId]),[{field_values:fieldValues,tags:['North'],lists:winner.lists,version:2}]);
  assert.deepEqual(await query(read,[partyId],mobile.tenantId),[]);
  const history=await audit('crm.profile.updated');
  assert.deepEqual(history.map(e=>e.actor_identity_id),[mobile.viewer.identityId,desktop.owner.identityId]);
  assert.ok(history.every(e=>e.target_id===partyId&&e.target_type==='party'));
  assert.doesNotMatch(JSON.stringify(history),/Central desk|North|Summer|Autumn|Spring/);
 });

 await t.test('a valid profile can be cleared without deleting its version history',async()=>{
  const {partyId}=await createPerson('Reset');
  const created=await edit(partyId,{tags:['Review']});
  assert.equal(created.version,1);
  const cleared=await edit(partyId,empty);
  assert.deepEqual(cleared,{partyId,...empty,version:2});
  assert.deepEqual(await profile(partyId),cleared);
  assert.deepEqual(await query('SELECT version FROM crm_party_profiles WHERE party_id=$1',[partyId]),[{version:2}]);
  await data(save(partyId,{...empty,expectedVersion:1,tags:['Old edit']}),409);
  assert.deepEqual(await profile(partyId),cleared);
 });

 const directory=async(filters={},headers=owner)=>data(get('/directory?'+new URLSearchParams(filters),headers));
 const views='/directory/views';
 await t.test('directory filters combine, personal views reopen and a stale or foreign removal cannot change the view',async()=>{
  await edit(second.partyId,{fieldValues:{[ids.number]:0},tags:['North'],lists:['Winter']});
  await edit(third.partyId,{fieldValues:{[ids.boolean]:false},tags:['North'],lists:['Winter']});
  const filters={type:'person',search:'Birch',tag:'North',list:'Winter'};
  const filtered=await directory(filters,viewer);
  assert.deepEqual(filtered.parties.map(p=>p.partyId),[second.partyId]);
  assert.equal(filtered.hasMore,false);
  assert.deepEqual((await directory({...filters,type:'organization'})).parties,[]);
  assert.deepEqual((await directory({...filters,tag:'West'})).parties,[]);
  assert.deepEqual((await directory({...filters,list:'Spring'})).parties,[]);
  assert.deepEqual((await directory({},foreign)).parties.map(p=>p.partyId),[outside.partyId]);
  const {view}=await data(post(views,{name:'Northern people',filters},viewer),201);
  assert.deepEqual(view.filters,filters);
  assert.equal(view.version,1);
  assert.deepEqual((await data(get(views,viewer))).views,[view]);
  await data(post(views,{name:'Northern People',filters},viewer),409);
  assert.deepEqual((await data(get(views))).views,[]);
  assert.deepEqual((await data(get(views,foreign))).views,[]);
  const remove=views+'/'+view.viewId+'/remove';
  await data(post(remove,{expectedVersion:1}),404);
  await data(post(remove,{expectedVersion:1},foreign),404);
  await data(post(remove,{expectedVersion:2},viewer),409);
  assert.deepEqual((await data(get(views,viewer))).views,[view]);
  assert.deepEqual(await data(post(remove,{expectedVersion:1},viewer)),{removed:true});
  assert.deepEqual((await data(get(views,viewer))).views,[]);
  const states=await query('SELECT owner_identity_id,state,version FROM crm_directory_views WHERE view_id=$1',[view.viewId]);
  assert.deepEqual(states,[{owner_identity_id:desktop.viewer.identityId,state:'archived',version:2}]);
  for(const event of ['crm.directory.view_saved','crm.directory.view_removed']){
   const entries=await audit(event);
   assert.equal(entries.length,1);
   assert.equal(entries[0].actor_identity_id,desktop.viewer.identityId);
   assert.equal(entries[0].target_id,view.viewId);
  }
  assert.deepEqual(await query('SELECT view_id FROM crm_directory_views WHERE view_id=$1',[view.viewId],mobile.tenantId),[]);
 });

 const subset=[second.partyId,third.partyId].sort();
 const selection=async()=>{
  const {parties}=await directory();
  const targets=parties.filter(p=>subset.includes(p.partyId));
  assert.equal(targets.length,2);
  return targets.map(({partyId,version,profileVersion})=>({partyId,version,profileVersion}))
   .sort((a,b)=>a.partyId.localeCompare(b.partyId));
 };
 const snapshot=()=>query('SELECT party_id,version,field_values,tags,lists FROM crm_party_profiles WHERE party_id=ANY($1::uuid[]) ORDER BY party_id',[subset]);
 const prepare=(body,headers=owner)=>post('/directory/bulk/preview',body,headers);
 const confirm=(body,headers=owner)=>post('/directory/bulk/confirm',body,headers);
 const bulkAudit=()=>audit('crm.directory.bulk_applied');
 const bulkChange=async()=>({operation:'add',field:'tags',value:'Reviewed group',selection:await selection()});
 await t.test('bulk review rejects unauthorized roles, duplicate selections, mixed tenants and changed instructions',async()=>{
  const change=await bulkChange();
  const before=await snapshot();
  for(const role of [viewer,staff])await data(prepare(change,role),403);
  const duplicate={...change,selection:[change.selection[0],change.selection[0]]};
  await data(prepare(duplicate),400);
  await data(prepare({...change,selection:[...change.selection,{partyId:outside.partyId,version:outside.version,profileVersion:0}]}),404);
  const {preview}=await data(prepare(change));
  assert.equal(preview.selectedCount,2);
  assert.equal(preview.changedCount,2);
  assert.equal(preview.unchangedCount,0);
  assert.ok(preview.token);
  const reviewed={...change,token:preview.token};
  await data(confirm(reviewed,viewer),403);
  await data(confirm(reviewed,staff),403);
  const crossTenant=await confirm(reviewed,foreign);
  assert.ok([404,409].includes(crossTenant.status));
  assert.deepEqual(await query("SELECT target_id FROM wimblo_platform.sensitive_audit WHERE action='crm.directory.bulk_applied'",[],mobile.tenantId),[]);
  await data(confirm({...reviewed,value:'Changed after review'}),409);
  await data(confirm({...reviewed,selection:change.selection.slice(0,1)}),409);
  assert.deepEqual(await snapshot(),before);
  assert.deepEqual(await bulkAudit(),[]);
 });
 await t.test('a change to the last selected profile invalidates the whole batch without partial writes',async()=>{
  const change=await bulkChange();
  const {preview}=await data(prepare(change));
  await edit(change.selection.at(-1).partyId,{lists:['Revised before confirmation']});
  const latest=await snapshot();
  await data(confirm({...change,token:preview.token}),409);
  assert.deepEqual(await snapshot(),latest);
  assert.deepEqual(await bulkAudit(),[]);
 });
 await t.test('an audit insert failure rolls back the full batch and leaves the reviewed request uncommitted',async()=>{
  const change=await bulkChange();
  const {preview}=await data(prepare(change));
  const before=await snapshot();
  // The disposable harness owns this database. Reject the audit write after the row updates.
  const url=localDatabaseUrl();
  url.pathname='/'+database;
  const fixture=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
  try{
   await fixture.withAdminSession(async session=>{
    await session.query(`ALTER TABLE wimblo_platform.sensitive_audit ADD CONSTRAINT fixture_reject_bulk
     CHECK (action <> 'crm.directory.bulk_applied') NOT VALID`);
    try{
     const rejected=await confirm({...change,token:preview.token});
     assert.equal(rejected.status,400);
    }finally{
     await session.query('ALTER TABLE wimblo_platform.sensitive_audit DROP CONSTRAINT fixture_reject_bulk');
    }
   });
  }finally{await fixture.end();}
  assert.deepEqual(await snapshot(),before);
  assert.deepEqual(await bulkAudit(),[]);
 });

 await t.test('simultaneous confirmations commit once and a reviewed removal preserves unchanged rows',async()=>{
  const change=await bulkChange();
  const before=await snapshot();
  const added=await createPerson('No profile');
  change.selection.push({partyId:added.partyId,version:added.version,profileVersion:0});
  const {preview}=await data(prepare(change));
  const body={...change,token:preview.token};
  const responses=await Promise.all([confirm(body),confirm(body)]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
  const counts={selectedCount:3,changedCount:3,unchangedCount:0};
  assert.deepEqual(responses.find(r=>r.status===200).data,counts);
  const committed=await snapshot();
  assert.equal(committed.length,2);
  for(const [index,row] of committed.entries()){
   const old=before[index];
   assert.equal(row.version,old.version+1);
   assert.deepEqual([...row.tags].sort(),[...old.tags,change.value].sort());
   assert.deepEqual(row.lists,old.lists);
   assert.deepEqual(row.field_values,old.field_values);
  }
  await data(confirm(body),409);
  assert.deepEqual(await profile(added.partyId),{partyId:added.partyId,...empty,tags:[change.value],version:1});
  assert.deepEqual(await snapshot(),committed);
  const history=await bulkAudit();
  assert.equal(history.length,1);
  assert.equal(history[0].actor_identity_id,desktop.owner.identityId);
  assert.equal(history[0].target_type,'directory_bulk');
  assert.deepEqual(history[0].details,{...counts,field:'tags',operation:'add'});
  const removal={operation:'remove',field:'lists',value:'Winter',selection:await selection()};
  const {preview:review}=await data(prepare(removal));
  assert.equal(review.changedCount,1);
  assert.equal(review.unchangedCount,1);
  assert.deepEqual(await data(confirm({...removal,token:review.token})),{selectedCount:2,changedCount:1,unchangedCount:1});
  const after=await snapshot();
  assert.deepEqual(after[1],committed[1]);
  assert.deepEqual(after[0],{...committed[0],lists:[],version:committed[0].version+1});
  assert.equal((await bulkAudit()).length,2);
 });

 await t.test('an inactive party cannot be changed and a stale review cannot reapply its tags',async()=>{
  const change=await bulkChange();
  change.value='Another review';
  const {preview}=await data(prepare(change));
  const row=change.selection.at(-1);
  const before=await snapshot();
  const history=await bulkAudit();
  const inactive=await data(call('PATCH',base+'/parties/'+row.partyId,owner,{expectedVersion:row.version,status:'inactive'}));
  assert.equal(inactive.party.status,'inactive');
  await data(save(row.partyId,{...empty,expectedVersion:row.profileVersion,tags:['Changed']}),409);
  await data(confirm({...change,token:preview.token}),409);
  assert.deepEqual(await snapshot(),before);
  assert.deepEqual(await bulkAudit(),history);
 });

 await t.test('a retained merge source cannot acquire a new profile',async()=>{
  const source=await createPerson('Duplicate');
  const survivor=await createPerson('Duplicate');
  const review=await data(post('/merges/preview',{sourcePartyId:source.partyId,targetPartyId:survivor.partyId,
   sourceVersion:source.version,targetVersion:survivor.version}));
  assert.equal(review.eligible,true);
  const confirmed=await data(post('/merges',{reviewedToken:review.reviewedToken,reason:'Reviewed identical synthetic records'},
   {...owner,'Idempotency-Key':'customization-merge'}));
  assert.equal(confirmed.source.status,'merged');
  const history=await audit('crm.profile.updated');
  await data(save(source.partyId,{...empty,tags:['Reopened'],expectedVersion:0}),409);
  assert.deepEqual(await query('SELECT party_id FROM crm_party_profiles WHERE party_id=$1',[source.partyId]),[]);
  assert.deepEqual(await audit('crm.profile.updated'),history);
 });
});
