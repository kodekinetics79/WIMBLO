import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {openPeople,responseFor,noOverflow} from './core-journey.mjs';

// Called with an authenticated owner and one selected, persisted party. All successful
// mutations go through the production UI; SQL below only reads persisted evidence.
export async function runCoreWorkflows({page,harness,account,mobile,party,displayName}){
 const id=party.partyId,actor=account.owner.identityId,assignee=account.viewer.identityId;
 assert.notEqual(actor,assignee,'Task must be assigned to another active member');
 const form=name=>page.getByRole('form',{name,exact:true});
 const saved=message=>page.getByRole('status').filter({hasText:message}).waitFor();
 const rows=(sql,params=[])=>harness.tenantPool.withTenantSession(account.tenantId,async session=>(await session.query(sql,params)).rows);
 async function submit(target,path,method,button,status=201){
  const [response]=await Promise.all([responseFor(target,path,method),button.click()]);
  const body=await response.json();
  assert.equal(response.status(),status,`${method} ${path}: ${JSON.stringify(body)}`);
  return body;
 }
 async function edit(target,name){
  await target.locator('[data-action="edit"]').click();
  const editor=target.getByRole('form',{name:'Edit relationship',exact:true});
  await editor.getByLabel('Display name',{exact:true}).fill(name);
  const result=await submit(target,`/api/crm/parties/${id}`,'PATCH',editor.getByRole('button',{name:'Save relationship',exact:true}),200);
  await target.getByRole('heading',{name,exact:true}).waitFor();
  return result.party;
 }
 const initialEvents=await rows('SELECT event_id FROM party_events WHERE target_id=$1 AND action=$2',[id,'party.updated']);
 const editedName=`${displayName} edited`;
 let updated=await edit(page,editedName);
 assert.equal(updated.version,party.version+1);
 await page.reload();
 await page.getByRole('heading',{name:editedName,exact:true}).waitFor();
 await page.locator('[data-action="edit"]').click();
 assert.equal(await form('Edit relationship').getByLabel('Display name',{exact:true}).inputValue(),editedName);
 assert.deepEqual(await rows('SELECT display_name,version FROM parties WHERE party_id=$1',[id]),[{display_name:editedName,version:updated.version}]);

 const contactValue=`core-${randomUUID()}@example.test`;
 await page.locator('[data-action="contact"]').click();
 await form('Add contact').getByLabel('Contact value',{exact:true}).fill(contactValue);
 await form('Add contact').getByLabel('Primary contact',{exact:true}).check();
 const {contact}=await submit(page,`/api/crm/parties/${id}/contacts`,'POST',form('Add contact').getByRole('button',{name:'Add contact',exact:true}));
 await saved('Contact added.');
 await page.getByRole('list',{name:'Saved contacts',exact:true}).getByText(contactValue,{exact:true}).waitFor();
 assert.deepEqual(await rows('SELECT party_id,display_value,is_primary FROM contact_points WHERE contact_id=$1',[contact.contactId]),[{party_id:id,display_value:contactValue,is_primary:true}]);
 assert.deepEqual(await rows('SELECT action,actor_identity_id FROM party_events WHERE target_id=$1',[contact.contactId]),[{action:'contact.created',actor_identity_id:actor}]);

 const summary=`Confirmed conversation ${randomUUID()}`;
 await page.locator('[data-action="activity"]').click();
 await form('Record activity').getByLabel('What happened?',{exact:true}).fill(summary);
 const {activity}=await submit(page,`/api/crm/subjects/${id}/activities`,'POST',form('Record activity').getByRole('button',{name:'Record activity',exact:true}));
 await saved('Activity recorded.');
 assert.deepEqual(await rows('SELECT subject_id,summary,actor_identity_id FROM crm_activities WHERE activity_id=$1',[activity.activityId]),[{subject_id:id,summary,actor_identity_id:actor}]);

 const title=`Follow up ${randomUUID()}`;
 await page.locator('[data-action="task"]').click();
 await form('Create task').getByLabel('Task title',{exact:true}).fill(title);
 await form('Create task').getByRole('combobox',{name:/^Task owner/}).selectOption(assignee);
 const {task}=await submit(page,`/api/crm/subjects/${id}/tasks`,'POST',form('Create task').getByRole('button',{name:'Create task',exact:true}));
 assert.equal(task.ownerIdentityId,assignee);
 await saved('Task created.');
 let currentTask=task;
 const savedWork=page.getByRole('region',{name:'Saved work',exact:true});
 for(const [button,status,shown] of [['Start task','in_progress','In progress'],['Complete task','completed','Completed']]){
  const result=await submit(page,`/api/crm/tasks/${task.taskId}`,'PATCH',savedWork.getByRole('button',{name:button,exact:true}),200);
  assert.equal(result.task.status,status);assert.equal(result.task.version,currentTask.version+1);currentTask=result.task;
  await savedWork.locator('article strong').filter({hasText:`${title} · ${shown}`}).waitFor();
 }
 const taskFacts=await rows('SELECT subject_id,title,status,owner_identity_id,version,completed_at FROM crm_tasks WHERE task_id=$1',[task.taskId]);
 assert.equal(taskFacts.length,1);assert.ok(taskFacts[0].completed_at);
 assert.deepEqual({...taskFacts[0],completed_at:undefined},{subject_id:id,title,status:'completed',owner_identity_id:assignee,version:currentTask.version,completed_at:undefined});
 const taskEvents=await rows('SELECT event_id,action,actor_identity_id,details FROM crm_task_events WHERE task_id=$1 ORDER BY occurred_at,event_id',[task.taskId]);
 assert.deepEqual(taskEvents.map(event=>[event.action,event.actor_identity_id,event.details.status]),[['created',actor,'open'],['updated',actor,'in_progress'],['completed',actor,'completed']]);

 const noteTitle=`Meeting note ${randomUUID()}`,originalBody='Original confirmed details.',revisedBody='Revised confirmed details; original retained.';
 await page.locator('[data-action="note"]').click();
 await form('Write note').getByLabel('Note title',{exact:true}).fill(noteTitle);
 await form('Write note').getByRole('textbox',{name:/^Note body/}).fill(originalBody);
 const {note}=await submit(page,`/api/crm/subjects/${id}/notes`,'POST',form('Write note').getByRole('button',{name:'Save note',exact:true}));
 await saved('Note saved.');
 await page.locator('[data-action="note"]').click();
 await form('Revise note').getByRole('textbox',{name:/^Note body/}).fill(revisedBody);
 const revision=await submit(page,`/api/crm/notes/${note.noteId}/revisions`,'POST',form('Revise note').getByRole('button',{name:'Save note changes',exact:true}));
 assert.equal(revision.note.currentRevision,note.currentRevision+1);assert.equal(revision.note.version,note.version+1);
 await saved('Note changes saved.');
 const noteRevisions=await rows('SELECT revision,body,actor_identity_id FROM crm_note_revisions WHERE note_id=$1 ORDER BY revision',[note.noteId]);
 assert.deepEqual(noteRevisions,[{revision:note.currentRevision,body:originalBody,actor_identity_id:actor},{revision:revision.note.currentRevision,body:revisedBody,actor_identity_id:actor}]);

 const [previousSubject]=await rows('SELECT owner_identity_id,version FROM crm_subjects WHERE subject_id=$1',[id]);
 const newOwner=previousSubject.owner_identity_id===assignee?actor:assignee;
 const previousOwnerEvents=await rows('SELECT event_id FROM crm_ownership_events WHERE subject_id=$1',[id]);
 await page.locator('[data-action="owner"]').click();
 await form('Change owner').getByRole('combobox',{name:/^Relationship owner/}).selectOption(newOwner);
 const {subject}=await submit(page,`/api/crm/subjects/${id}/owner`,'PATCH',form('Change owner').getByRole('button',{name:'Change owner',exact:true}),200);
 await saved('Owner changed.');
 assert.equal(subject.version,previousSubject.version+1);
 assert.deepEqual(await rows('SELECT owner_identity_id,version FROM crm_subjects WHERE subject_id=$1',[id]),[{owner_identity_id:newOwner,version:subject.version}]);
 const ownerEvents=await rows('SELECT event_id,from_owner_identity_id,to_owner_identity_id,actor_identity_id FROM crm_ownership_events WHERE subject_id=$1',[id]);
 const addedOwners=ownerEvents.filter(event=>!previousOwnerEvents.some(previous=>previous.event_id===event.event_id));
 assert.equal(addedOwners.length,1);
 assert.deepEqual({...addedOwners[0],event_id:undefined},{event_id:undefined,from_owner_identity_id:previousSubject.owner_identity_id,to_owner_identity_id:newOwner,actor_identity_id:actor});

 // A second page shares the owner's existing session: no TOTP replay or injected cookie.
 const stale=await page.context().newPage();
 try{
  await stale.goto(`${harness.origin}/?view=people`);
  await stale.getByRole('heading',{name:editedName,exact:true}).waitFor();
  const staleEditor=stale.getByRole('form',{name:'Edit relationship',exact:true});
  await stale.locator('[data-action="edit"]').click();
  await staleEditor.getByLabel('Display name',{exact:true}).fill(displayName);
  updated=await edit(page,`${displayName} concurrent`);
  const eventsBeforeConflict=await rows('SELECT event_id FROM party_events WHERE target_id=$1 AND action=$2 ORDER BY event_id',[id,'party.updated']);
  await submit(stale,`/api/crm/parties/${id}`,'PATCH',staleEditor.getByRole('button',{name:'Save relationship',exact:true}),409);
  await stale.getByRole('alert').filter({hasText:'This record changed elsewhere.'}).waitFor();
  assert.equal(await staleEditor.getByLabel('Display name',{exact:true}).inputValue(),displayName,'Stale conflict must retain input');
  assert.deepEqual(await rows('SELECT display_name,version FROM parties WHERE party_id=$1',[id]),[{display_name:updated.displayName,version:updated.version}]);
  assert.deepEqual(await rows('SELECT event_id FROM party_events WHERE target_id=$1 AND action=$2 ORDER BY event_id',[id,'party.updated']),eventsBeforeConflict,'Rejected stale write must not append a success event');
  await stale.getByRole('button',{name:'Reload current record',exact:true}).click();
  await stale.getByRole('heading',{name:updated.displayName,exact:true}).waitFor();
  assert.equal(await staleEditor.getByLabel('Display name',{exact:true}).inputValue(),updated.displayName);
  updated=await edit(stale,displayName);
  assert.equal(await stale.getByRole('alert').count(),0,'Successful retry clears stale failure');
  await noOverflow(stale);
 }finally{await stale.close();}
 await page.reload();
 await page.getByRole('heading',{name:displayName,exact:true}).waitFor();
 await page.getByRole('list',{name:'Saved contacts'}).getByText(contactValue,{exact:true}).waitFor();
 await page.getByRole('combobox',{name:/^Saved task/}).selectOption(task.taskId);
 await page.getByRole('region',{name:'Saved work',exact:true}).locator('article strong').filter({hasText:`${title} · Completed`}).waitFor();
 await page.getByRole('combobox',{name:/^Saved note/}).selectOption(note.noteId);
 await page.locator('[data-action="note"]').click();
 await form('Revise note').waitFor();
 assert.equal(await form('Revise note').getByRole('textbox',{name:/^Note body/}).inputValue(),revisedBody);
 await page.locator('[data-action="owner"]').click();
 assert.equal(await form('Change owner').getByRole('combobox',{name:/^Relationship owner/}).inputValue(),newOwner);
 await noOverflow(page);

 const timelineResponse=responseFor(page,`/api/crm/subjects/${id}/timeline`,'GET');
 if(mobile)await page.getByRole('button',{name:'Menu, open navigation',exact:true}).click();
 await page.getByRole('navigation',{name:'Workspace sections'}).getByRole('button',{name:'Tasks & history',exact:true}).click();
 const response=await timelineResponse;assert.equal(response.status(),200);
 let timeline=await response.json(),items=[...timeline.items];
 await page.getByRole('heading',{name:`History for ${displayName}`,exact:true}).waitFor();
 while(timeline.nextCursor){
  const more=responseFor(page,`/api/crm/subjects/${id}/timeline`,'GET');
  await page.getByRole('button',{name:'Load more',exact:true}).click();
  const next=await more;assert.equal(next.status(),200);timeline=await next.json();items.push(...timeline.items);
 }
 const expected=[{kind:'activity',id:activity.activityId,version:1},...taskEvents.map(event=>({kind:'task',id:event.event_id,version:1})),...noteRevisions.map(entry=>({kind:'note',id:note.noteId,version:entry.revision})),...addedOwners.map(event=>({kind:'ownership',id:event.event_id,version:1}))];
 for(const event of expected)assert.equal(items.filter(item=>item.kind===event.kind&&item.id===event.id&&item.version===event.version).length,1,`Retained timeline event ${JSON.stringify(event)}`);
 assert.equal(await page.locator('.record-timeline li').count(),items.length,'Every returned history item must be rendered');
 await page.locator('.record-timeline').getByText(summary,{exact:true}).waitFor();
 await noOverflow(page);
 const timelineRecovery=await runTimelineUnavailableRetry({page,origin:harness.origin,subjectId:id,mobile,expectedItems:items});
 await openPeople(page,mobile);
 await page.getByRole('heading',{name:displayName,exact:true}).waitFor();
 const finalEvents=await rows('SELECT event_id,actor_identity_id FROM party_events WHERE target_id=$1 AND action=$2',[id,'party.updated']);
 const edits=finalEvents.filter(event=>!initialEvents.some(previous=>previous.event_id===event.event_id));
 assert.equal(edits.length,3,'Initial edit, concurrent edit and explicit retry each append one audit fact');
 assert.ok(edits.every(event=>event.actor_identity_id===actor));
 assert.deepEqual(await rows('SELECT display_name,version FROM parties WHERE party_id=$1',[id]),[{display_name:displayName,version:updated.version}]);
 const session=await page.evaluate(async()=>{const response=await fetch('/api/auth/me');return {status:response.status,body:await response.json()};});
 assert.equal(session.status,200);assert.equal(session.body.identity.identityId,actor);assert.equal(session.body.membership.role,'owner');
 return {scope:'relationship-workflows',partyId:id,party:updated,displayName,editReload:true,contact:{contactId:contact.contactId,persisted:true,auditActor:true},activity:{activityId:activity.activityId,persisted:true,actorVerified:true},task:{taskId:task.taskId,ownerIdentityId:assignee,status:currentTask.status,version:currentTask.version,auditEvents:taskEvents.length,reloaded:true},note:{noteId:note.noteId,retainedRevisions:noteRevisions.length,currentRevision:revision.note.currentRevision,reloaded:true},ownership:{ownerIdentityId:newOwner,version:subject.version,auditEvents:addedOwners.length,reloaded:true},staleConflict:{status:409,draftRetained:true,noWrite:true,explicitReloadRetry:true},timeline:{renderedItems:items.length,verifiedEvents:expected.length},timelineRecovery,partyUpdateAuditEvents:edits.length,noOverflow:true,ownerSessionPreserved:true,excluded:['attachments','other Core workflows','restart durability','deployment','customer acceptance']};
}

// Separately labeled fault injection; never supplies a successful response or changes
// database state. The existing successful timeline journey runs before this check.
export async function runTimelineUnavailableRetry({page,origin,subjectId,mobile,expectedItems}){
 const path=`/api/crm/subjects/${subjectId}/timeline`;
 const match=url=>url.origin===origin&&url.pathname===path;
 let abortedRequests=0;
 const abortOnce=async route=>{assert.equal(route.request().method(),'GET');abortedRequests++;await route.abort('failed');};
 await openPeople(page,mobile);
 // The person's page reads the same timeline path. Let it finish, so the abort hits the history's own read on Tasks & history.
 await page.locator('.person-section').filter({has:page.getByRole('heading',{level:3,name:'Timeline',exact:true})}).getByRole('listitem').first().waitFor();
 await page.route(match,abortOnce,{times:1});
 try{
  if(mobile)await page.getByRole('button',{name:'Menu, open navigation',exact:true}).click();
  await page.getByRole('navigation',{name:'Workspace sections'}).getByRole('button',{name:'Tasks & history',exact:true}).click();
  await page.locator('.record-timeline').getByRole('alert').filter({hasText:'The workspace could not be reached.'}).waitFor();
  assert.equal(abortedRequests,1,'Only one actual timeline GET is aborted');
  assert.equal(await page.getByRole('heading',{name:'No history yet',exact:true}).count(),0,'Unavailable history must not claim successful empty history');
  assert.equal(await page.locator('.record-timeline li').count(),0,'Failed read must not fabricate history');
  await noOverflow(page);
 }finally{await page.unroute(match,abortOnce);}
 const [retry]=await Promise.all([responseFor(page,path,'GET'),page.locator('.record-timeline').getByRole('button',{name:'Try again',exact:true}).click()]);
 assert.equal(retry.status(),200,'Retry must reach the real production backend');
 const recovered=await retry.json(),limit=Number(new URL(retry.url()).searchParams.get('limit')),identity=item=>({kind:item.kind,id:item.id,version:item.version,summary:item.summary});
 assert.ok(Number.isSafeInteger(limit)&&limit>0);
 assert.equal(recovered.items.length,Math.min(limit,expectedItems.length),'Retry must restore the complete requested page');
 assert.deepEqual(recovered.items.map(identity),expectedItems.slice(0,recovered.items.length).map(identity),'Real retry restores the previously verified saved history');
 assert.ok(recovered.items.length>0,'This negative journey starts with persisted history');
 await page.waitForFunction(count=>document.querySelectorAll('.record-timeline li').length===count,recovered.items.length);
 assert.equal(await page.locator('.record-timeline').getByRole('alert').count(),0,'Successful retry clears the unavailable error');
 assert.equal(await page.getByRole('heading',{name:'No history yet',exact:true}).count(),0);
 assert.equal(abortedRequests,1);await noOverflow(page);
 return {kind:'controlled-request-abort',abortedRequests,unavailableNotEmpty:true,realRetryStatus:retry.status(),restoredItems:recovered.items.length,errorCleared:true};
}
