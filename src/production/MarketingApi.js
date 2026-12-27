const base='/marketing/contacts';
const id=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const text=v=>typeof v==='string'&&Boolean(v.trim());
const positive=v=>Number.isSafeInteger(v)&&v>0;
const bool=v=>typeof v==='boolean';
const line=s=>!/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(s);
const reasonValid=s=>text(s)&&s.trim().length>=3&&s.length<=500&&line(s);
const actions=['grant','withdraw','suppress','release'];
function check(ok,message='Could not verify email permission data.'){if(!ok)throw new Error(message);}
function pageNumber(page){check(positive(page)&&page<=9999999);}
export function mayManage(access){
 return Boolean(access?.admin&&access.writable&&['admin','owner'].includes(access.role));
}
export function decisionsFor(contact,access){
 if(!mayManage(access))return [];
 const {active,primary,suppressed,consent,recordedName,held}=contact;
 // A merged record's address can only lose permission.
 if(recordedName)return [...(consent!=='withdrawn'?['withdraw']:[]),...(suppressed?[]:['suppress'])];
 if(suppressed)return active?['release']:[];
 const decisions=[];
 if(active&&primary&&!held&&consent!=='granted')decisions.push('grant');
 if(consent!=='withdrawn')decisions.push('withdraw');
 decisions.push('suppress');
 return decisions;
}
function verifyContact(row){
 check(id(row.contactId)&&id(row.partyId)&&text(row.partyName)&&text(row.email));
 check(row.recordedName===undefined||text(row.recordedName)&&id(row.personPartyId));
 check(row.earlierWithdrawal===undefined||row.earlierWithdrawal===true);
 check(positive(row.partyVersion)&&positive(row.contactVersion)&&Number.isSafeInteger(row.version)&&row.version>=0);
 check([row.primary,row.active,row.suppressed,row.eligible].every(bool)&&['unknown','granted','withdrawn'].includes(row.consent));
 check(!row.suppressed||row.consent==='withdrawn');
 check(row.version>0||row.consent==='unknown');
 check(row.held===undefined||row.held===true);
 check(row.eligible===(row.primary&&row.active&&row.consent==='granted'&&!row.suppressed&&!row.earlierWithdrawal&&!row.held));
 return row;
}
function verifyHistory({contact,events,page,hasMore},contactId,requested){
 verifyContact(contact);
 check(contact.contactId===contactId&&page===requested&&Array.isArray(events));
 const top=contact.version-25*(page-1);
 check(events.length===Math.max(0,Math.min(top,25))&&hasMore===(top>25));
 for(const [i,event] of events.entries()){
  check(positive(event.contactVersion)&&event.contactVersion<=contact.contactVersion);
  check(event.version===top-i&&actions.includes(event.action)&&id(event.actorIdentityId)&&reasonValid(event.reason));
  check(text(event.at)&&event.at.endsWith('Z')&&Number.isFinite(Date.parse(event.at)));
 }
 if(page===1&&events.length){
  const latest=events[0].action;
  check(contact.suppressed===(latest==='suppress'));
  if(contact.consent==='granted')check(events[0].contactVersion===contact.contactVersion);
  // A CRM edit invalidates a prior grant. History alone cannot establish consent.
  check(latest==='grant'?['granted','unknown'].includes(contact.consent):contact.consent==='withdrawn');
 }
 return {contact,events,page,hasMore};
}

export function decisionCommand(contact,access,action,value){
 const {contactId,version,contactVersion,partyVersion}=verifyContact(contact);
 check(decisionsFor(contact,access).includes(action),'This action is unavailable for the current address.');
 const reason=String(value??'').trim();
 check(reasonValid(reason),'Enter a reason of 3 to 500 characters on one line.');
 return {contactId,path:base+'/'+contactId+'/decisions',
  body:{requestId:crypto.randomUUID(),expectedVersion:version,contactVersion,partyVersion,action,reason}};
}

export function createMarketingApi(client){
 return {
  async list(query,page,signal){
   pageNumber(page);
   const q=query.trim();check(q.length<=320&&line(q),'Enter a name or email address of up to 320 characters on one line.');
   const result=await client.request(base+'?'+new URLSearchParams({q,page:String(page)}),{signal});
   const {contacts,hasMore}=result;
   check(result.page===page&&bool(hasMore)&&Array.isArray(contacts)&&contacts.length<=25&&(!hasMore||contacts.length===25));
   contacts.forEach(verifyContact);check(new Set(contacts.map(row=>row.contactId)).size===contacts.length);
   return {contacts,page,hasMore};
  },
  async detail(contactId,page,signal){
   check(id(contactId));pageNumber(page);
   const data=await client.request(base+'/'+contactId+'?page='+page,{signal});
   return verifyHistory(data,contactId,page);
  },
  async save({contactId,path,body},signal){
   const result=await client.request(path,{method:'POST',body,signal});
   check(result.requestId===body.requestId&&result.contactId===contactId&&result.action===body.action&&
    result.version===body.expectedVersion+1&&bool(result.replayed));
   return result;
  }
 };
}

export function verifyDecision({contact,events,page},{contactId,body},result){
 check(page===1&&contact.contactId===contactId&&contact.version>=result.version);
 const event=events.find(item=>item.version===result.version);
 if(contact.version-result.version<25)check(event?.action===body.action&&event.reason===body.reason&&event.contactVersion===body.contactVersion);
 if(contact.version>result.version)return 'Decision saved. A newer decision is shown.';
 if(contact.contactVersion!==body.contactVersion||contact.partyVersion!==body.partyVersion)return 'Decision saved. The CRM record has changed. Check the current address and permission.';
 return 'Decision saved.';
}
