import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {parseExtendedCsv,getExtendedImportAdapter} from '../server/production/crmImportEntities.js';

const tenantId=randomUUID(),partyId=randomUUID(),otherId=randomUUID(),targetId=randomUUID();
const sourceSystem='legacy',hash='a'.repeat(64),at='2026-12-17T12:00:00.000Z';
const configOf=entityType=>parseExtendedCsv('ignored',entityType,(_csv,config)=>config);
const mapping=(extra={})=>({target_subject_id:targetId,target_version:1,current_target_version:1,source_row_hash:hash,...extra});
const row=(extra={})=>({rowNumber:2,externalKey:'row-1',rowHash:hash,...extra});
const reference=(extra={})=>({entity_type:'people',external_key:'P-1',target_subject_id:partyId,target_version:2,current_target_version:2,party_type:'person',status:'active',source_row_hash:hash,...extra});
const scope=(rows,extra={})=>({tenantId,sourceSystem,parsed:{rows},byKey:new Map(),lock:true,...extra});
const sessionWith=(impl)=>({query:async(sql,values)=>impl(sql,values)});
const empty={rows:[],rowCount:0};

test('extended import templates are exact, bounded and do not accept hidden verification fields',()=>{
 const org=configOf('organizations'),contacts=configOf('contacts'),relationships=configOf('relationships');
 assert.deepEqual(org.required,['external_key','display_name','legal_name']);
 assert.deepEqual(contacts.required,['external_key','party_type','party_external_key','type','value']);
 assert.deepEqual(relationships.required,['external_key','from_party_type','from_party_external_key','to_party_type','to_party_external_key','type','effective_from']);
 for(const config of [org,contacts,relationships]){
  assert.equal(config.strictHeaders,true);
  for(const field of config.required)assert.ok(Number.isSafeInteger(config.fieldLimits[field])&&config.fieldLimits[field]>0);
 }
 assert.throws(()=>configOf('unknown'),/entity/i);
});

test('contact normalization matches canonical contact creation and rejects invalid values without PII',()=>{
 const {transform}=configOf('contacts');
 assert.deepEqual(transform({party_type:'people',party_external_key:'P-1',type:'email',value:'Ada@Example.test'}),{partyType:'people',partyExternalKey:'P-1',type:'email',value:'Ada@Example.test',normalizedValue:'ada@example.test'});
 for(const [type,value] of [['email','private-secret'],['phone','PRIVATE'],['website','javascript:private-secret'],['address','x'.repeat(321)]]){
  assert.throws(()=>transform({party_type:'people',party_external_key:'P-1',type,value}),error=>error.field==='value'&&!error.message.includes('private-secret')&&!error.message.includes('PRIVATE'));
 }
 assert.throws(()=>transform({party_type:'other',party_external_key:'P-1',type:'email',value:'a@example.test'}),error=>error.field==='party_type');
});

test('relationship import validates ISO calendar days, types and references conservatively',()=>{
 const {transform}=configOf('relationships');
 const base={from_party_type:'people',from_party_external_key:'P-1',to_party_type:'organizations',to_party_external_key:'O-1',type:'member',effective_from:'2024-02-29'};
 assert.equal(transform(base).effectiveFrom,'2024-02-29');
 for(const effective_from of ['2025-02-29','2024-02-30','2024-13-01','2024-1-1'])assert.throws(()=>transform({...base,effective_from}),error=>error.field==='effective_from');
 assert.throws(()=>transform({...base,type:'other-private'}),error=>error.field==='type');
 assert.throws(()=>transform({...base,to_party_type:'person'}),error=>error.field==='to_party_type');
});

test('organization import detects canonical conflicts in a file, existing records, and does not merge',async()=>{
 const adapter=getExtendedImportAdapter('organizations');
 const first=row({displayName:'Community Center',legalName:'Community Center Inc'});
 const second=row({rowNumber:3,externalKey:'different',displayName:'  COMMUNITY CENTER ',legalName:'Other Organization'});
 await assert.rejects(()=>adapter.resolve(sessionWith(()=>empty),scope([first,second])),error=>error.code==='PERSISTENCE_CONFLICT'&&!error.message.includes('Community Center'));
 const queries=[];
 await assert.rejects(()=>adapter.resolve(sessionWith((sql,args)=>{queries.push({sql,args});return {rows:[{party_id:otherId}],rowCount:1};}),scope([first])),/row 2/i);
 assert.equal(queries[0].args[0],tenantId);
 assert.match(queries[0].sql,/p\.tenant_id=\$1/);
 assert.match(queries[0].sql,/lower\(/i);
});

test('contacts require exact same-tenant source mapping and an active, current canonical party',async()=>{
 const adapter=getExtendedImportAdapter('contacts'),contact=row({partyType:'people',partyExternalKey:'P-1',type:'email',value:'Ada@Example.test',normalizedValue:'ada@example.test'});
 const calls=[];
 const valid=sessionWith((sql,args)=>{calls.push({sql,args});return sql.includes('/*import-entity:references*/')?{rows:[reference()],rowCount:1}:empty;});
 const facts=await adapter.resolve(valid,scope([contact]));
 assert.equal(facts.get(contact.externalKey).party.partyId,partyId);
 const query=calls.find(call=>call.sql.includes('/*import-entity:references*/'));
 assert.deepEqual(query.args,[tenantId,sourceSystem,['people'],['P-1']]);
 assert.match(query.sql,/m\.tenant_id=\$1/);
 assert.match(query.sql,/FOR UPDATE OF m,p/);
 for(const invalid of [[],[reference({current_target_version:3})],[reference({status:'inactive'})],[reference({party_type:'organization'})]]){
  await assert.rejects(()=>adapter.resolve(sessionWith(()=>({rows:invalid,rowCount:invalid.length})),scope([contact])),error=>error.code==='PERSISTENCE_CONFLICT'&&!error.message.includes('P-1'));
 }
 const noLock=sessionWith((sql)=>{assert.doesNotMatch(sql,/FOR UPDATE/);return sql.includes('/*import-entity:references*/')?{rows:[reference()],rowCount:1}:empty;});
 await adapter.resolve(noLock,scope([contact],{lock:false}));
});

test('contacts refuse existing canonical duplicates, moved references, and source changes; exact replay stays unchanged',async()=>{
 const adapter=getExtendedImportAdapter('contacts'),contact=row({partyType:'people',partyExternalKey:'P-1',type:'email',value:'Ada@Example.test',normalizedValue:'ada@example.test'});
 const withContact=existing=>sessionWith(sql=>sql.includes('/*import-entity:references*/')?{rows:[reference()],rowCount:1}:{rows:existing,rowCount:existing.length});
 const found={contact_id:targetId,party_id:partyId,status:'active'};
 await assert.rejects(()=>adapter.resolve(withContact([found]),scope([contact])),/duplicate/i);
 const matched=scope([contact],{byKey:new Map([[contact.externalKey,mapping()]])});
 assert.equal((await adapter.resolve(withContact([found]),matched)).get(contact.externalKey).party.partyId,partyId);
 await assert.rejects(()=>adapter.resolve(withContact([{...found,party_id:otherId}]),matched),/review/i);
 await assert.rejects(()=>adapter.resolve(withContact([]),scope([contact],{byKey:new Map([[contact.externalKey,mapping({source_row_hash:'b'.repeat(64)})]])})),/review/i);
 await assert.rejects(()=>adapter.resolve(withContact([]),scope([contact,row({...contact,rowNumber:3,externalKey:'row-2'})])),/duplicate/i);
});

test('relationship source references are same-source, directional and cannot self-link or duplicate an active pair/type',async()=>{
 const adapter=getExtendedImportAdapter('relationships'),relationship=row({fromPartyType:'people',fromPartyExternalKey:'P-1',toPartyType:'organizations',toPartyExternalKey:'O-1',type:'member',effectiveFrom:'2024-02-29'});
 const orgRef=reference({entity_type:'organizations',external_key:'O-1',target_subject_id:otherId,party_type:'organization'});
 const withRefs=(refs,existing=[])=>sessionWith(sql=>sql.includes('/*import-entity:references*/')?{rows:refs,rowCount:refs.length}:{rows:existing,rowCount:existing.length});
 const facts=await adapter.resolve(withRefs([orgRef,reference()]),scope([relationship]));
 assert.equal(facts.get(relationship.externalKey).fromParty.partyId,partyId);
 assert.equal(facts.get(relationship.externalKey).toParty.partyId,otherId);
 await assert.rejects(()=>adapter.resolve(withRefs([reference()]),scope([row({...relationship,toPartyType:'people',toPartyExternalKey:'P-1'})])),/same party/i);
 await assert.rejects(()=>adapter.resolve(withRefs([orgRef,reference()]),scope([relationship,row({...relationship,rowNumber:3,externalKey:'row-2'})])),/duplicate/i);
 const found={relationship_id:targetId,status:'active',effective_from:'2024-02-29'};
 await assert.rejects(()=>adapter.resolve(withRefs([orgRef,reference()],[found]),scope([relationship])),/duplicate/i);
 const matched=scope([relationship],{byKey:new Map([[relationship.externalKey,mapping()]])});
 await adapter.resolve(withRefs([orgRef,reference()],[found]),matched);
 await assert.rejects(()=>adapter.resolve(withRefs([orgRef,reference()],[{...found,effective_from:'2024-03-01'}]),matched),/review/i);
});

test('apply creates canonical organization/subject or fenced name updates only, with typed result for common audit',async()=>{
 const adapter=getExtendedImportAdapter('organizations'),org=row({displayName:'New name',legalName:'New legal name'}),calls=[];
 const session=sessionWith((sql,args)=>{calls.push({sql,args});return sql.includes('/*import-entity:organization-party-update*/')?{rows:[{version:2}],rowCount:1}:{rows:[{version:1}],rowCount:1};});
 assert.deepEqual(await adapter.apply(session,{tenantId,sourceSystem,row:org,now:at,targetId}),{targetId,targetVersion:1,targetType:'party',action:'party.created'});
 assert.equal(calls.length,3);
 assert.match(calls[2].sql,/crm_subjects/);
 assert.deepEqual(await adapter.apply(session,{tenantId,sourceSystem,row:org,mapping:mapping(),now:at,targetId}),{targetId,targetVersion:2,targetType:'party',action:'party.updated'});
 const update=calls.find(call=>call.sql.includes('/*import-entity:organization-party-update*/'));
 assert.match(update.sql,/version=\$5/);assert.equal(update.args[4],1);
 await assert.rejects(()=>adapter.apply(sessionWith(()=>empty),{tenantId,sourceSystem,row:org,mapping:mapping(),now:at,targetId}),/stale|changed/i);
});

test('apply creates contact without primary or verification, active directional relationship, no mapped updates',async()=>{
 const calls=[],session=sessionWith((sql,args)=>{calls.push({sql,args});return {rows:[{version:1}],rowCount:1};});
 const contacts=getExtendedImportAdapter('contacts'),contact=row({type:'email',value:'Ada@Example.test',normalizedValue:'ada@example.test'}),contactScope={tenantId,sourceSystem,row:contact,facts:{party:{partyId}},now:at,targetId};
 assert.deepEqual(await contacts.apply(session,contactScope),{targetId,targetVersion:1,targetType:'contact',action:'contact.created'});
 assert.match(calls[0].sql,/is_primary,verified_at/);assert.match(calls[0].sql,/false,NULL/);
 await assert.rejects(()=>contacts.apply(session,{...contactScope,mapping:mapping()}),/review/i);
 const relationships=getExtendedImportAdapter('relationships'),relationshipScope={tenantId,sourceSystem,row:row({type:'member',effectiveFrom:'2024-02-29'}),facts:{fromParty:{partyId},toParty:{partyId:otherId}},now:at,targetId};
 assert.deepEqual(await relationships.apply(session,relationshipScope),{targetId,targetVersion:1,targetType:'relationship',action:'relationship.created'});
 assert.match(calls[1].sql,/'active'/);assert.deepEqual(calls[1].args.slice(2,6),[partyId,otherId,'member','2024-02-29']);
 await assert.rejects(()=>relationships.apply(session,{...relationshipScope,mapping:mapping()}),/review/i);
});

test('explicit organization links validate the selected UUID and bind exact active identity without mutating the party',async()=>{
 const config=configOf('organizations');
 assert.deepEqual(config.optional,['existing_party_id']);
 assert.equal(config.transform({display_name:'ABC',legal_name:'ABC Inc',existing_party_id:targetId.toUpperCase()}).existingPartyId,targetId);
 assert.throws(()=>config.transform({display_name:'ABC',legal_name:'ABC Inc',existing_party_id:'PRIVATE'}),error=>error.field==='existing_party_id'&&!error.message.includes('PRIVATE'));
 const adapter=getExtendedImportAdapter('organizations'),org=row({displayName:'ABC',legalName:'ABC Inc',existingPartyId:targetId}),calls=[];
 const found=sessionWith((sql,args)=>{calls.push({sql,args});return {rows:[{party_id:targetId,version:3}],rowCount:1};});
 const facts=await adapter.resolve(found,scope([org]));
 assert.deepEqual(facts.get(org.externalKey),{linkedTargetId:targetId,linkedTargetVersion:3});
 assert.deepEqual(calls[0].args,[tenantId,targetId,'ABC','ABC Inc',sourceSystem,org.externalKey]);
 assert.match(calls[0].sql,/p\.status='active'/);
 assert.match(calls[0].sql,/p\.display_name=\$3 AND o\.legal_name=\$4/);
 assert.match(calls[0].sql,/m\.source_system=\$5 AND m\.entity_type='organizations'/);
 assert.match(calls[0].sql,/FOR UPDATE OF p,o/);
 await assert.rejects(()=>adapter.resolve(sessionWith(()=>empty),scope([org])),/review/i);
 await assert.rejects(()=>adapter.resolve(found,scope([org],{byKey:new Map([[org.externalKey,mapping({target_subject_id:otherId})]])})),/differs/i);
});

test('real shared parser decodes quoted UTF-8 rows, bounds row issues, and rejects unknown consent columns',async()=>{
 const {parseCsv}=await import('../server/production/crmImportService.js');
 const parse=(csv,type)=>parseExtendedCsv(csv,type,parseCsv);
 const org=parse('external_key,display_name,legal_name\r\nO-1,"Community, Inc",Community Incorporated\r\n','organizations');
 assert.equal(org.validCount,1);assert.equal(org.rows[0].displayName,'Community, Inc');
 const invalid=parse('external_key,party_type,party_external_key,type,value\nC-1,people,P-1,email,PRIVATE\nC-2,people,P-1,email,a@example.test\nC-2,people,P-1,email,b@example.test\nC-3,other,P-1,email,a@example.test\n','contacts');
 assert.equal(invalid.rowCount,4);assert.equal(invalid.validCount,1);assert.equal(invalid.invalidCount,3);
 assert.deepEqual(invalid.errors.map(error=>error.code),['INVALID_VALUE','DUPLICATE_EXTERNAL_KEY','INVALID_VALUE']);
 assert.doesNotMatch(JSON.stringify(invalid.errors),/PRIVATE|example/);
 assert.throws(()=>parse('external_key,party_type,party_external_key,type,value,verified_at\nC-1,people,P-1,email,a@example.test,2026-01-01\n','contacts'),/unsupported header/i);
 assert.throws(()=>parse('external_key,party_type,party_external_key,type,value,consent\nC-1,people,P-1,email,a@example.test,yes\n','contacts'),/unsupported header/i);
 assert.throws(()=>parse('external_key,party_type,party_external_key,type,value,is_primary\nC-1,people,P-1,email,a@example.test,true\n','contacts'),/unsupported header/i);
 const plain='external_key,display_name,legal_name\nO-1,ABC,ABC Inc\n';
 const chosen=`external_key,display_name,legal_name,existing_party_id\nO-1,ABC,ABC Inc,${targetId}\n`;
 const first=parse(plain,'organizations'),second=parse(chosen,'organizations');
 assert.equal(first.rows[0].rowHash,second.rows[0].rowHash,'selection metadata changes review source bytes, not business row hash');
 assert.notEqual(first.sourceSha256,second.sourceSha256);
 assert.equal(second.rows[0].existingPartyId,targetId);
});

test('spreadsheet BOM is accepted on quoted header but exact original bytes remain hashed',async()=>{
 const {parseCsv}=await import('../server/production/crmImportService.js');
 const raw='"external_key",display_name,legal_name\nO-1,ABC,ABC Inc\n';
 const ordinary=parseExtendedCsv(raw,'organizations',parseCsv);
 const spreadsheet=parseExtendedCsv('\uFEFF'+raw,'organizations',parseCsv);
 assert.equal(spreadsheet.validCount,1);
 assert.equal(spreadsheet.rows[0].rowHash,ordinary.rows[0].rowHash);
 assert.notEqual(spreadsheet.sourceSha256,ordinary.sourceSha256);
 assert.equal(spreadsheet.byteCount,ordinary.byteCount+3);
});

test('reordered strict entity headers keep canonical row hash but bind different exact CSV bytes',async()=>{
 const {parseCsv}=await import('../server/production/crmImportService.js');
 const ordinary=parseExtendedCsv('external_key,party_type,party_external_key,type,value\nC-1,people,P-1,email,a@example.test\n','contacts',parseCsv);
 const reordered=parseExtendedCsv('value,type,external_key,party_type,party_external_key\na@example.test,email,C-1,people,P-1\n','contacts',parseCsv);
 assert.equal(reordered.validCount,1);
 assert.equal(reordered.rows[0].rowHash,ordinary.rows[0].rowHash);
 assert.notEqual(reordered.sourceSha256,ordinary.sourceSha256);
});

test('mapped organization with explicit target selection cannot overwrite or bypass exact-name review',async()=>{
 const adapter=getExtendedImportAdapter('organizations'),org=row({displayName:'ABC',legalName:'ABC Inc',existingPartyId:targetId});
 const sameMapping=scope([org],{byKey:new Map([[org.externalKey,mapping()]])});
 await assert.rejects(()=>adapter.resolve(sessionWith(()=>empty),sameMapping),/selected organization/i);
 const selected=sessionWith(sql=>sql.includes('/*import-entity:organization-link*/')?{rows:[{party_id:targetId,version:1}],rowCount:1}:empty);
 const facts=await adapter.resolve(selected,sameMapping);
 assert.deepEqual(facts.get(org.externalKey),{});
 const changed=scope([org],{byKey:new Map([[org.externalKey,mapping({source_row_hash:'b'.repeat(64)})]])});
 await assert.rejects(()=>adapter.resolve(selected,changed),/selected organization.*review/i);
});
