const base='/event-checkin/events';
const id=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const text=value=>typeof value==='string'&&Boolean(value.trim());
const positive=n=>Number.isSafeInteger(n)&&n>0;
const instant=value=>text(value)&&value.endsWith('Z')&&Number.isFinite(Date.parse(value));
function check(ok){if(!ok)throw new Error('Could not verify check-in data.');}
function unique(items,key){
 check(Array.isArray(items)&&items.every(item=>id(item[key]))&&new Set(items.map(item=>item[key])).size===items.length);
}
// The workspace zone travels with the helper's own event; helpers read no settings.
function summary({eventId,name,startsAt,endsAt,location,assignmentVersion,timeZone}){
 check(id(eventId)&&positive(assignmentVersion)&&text(name)&&text(location)&&instant(startsAt)&&instant(endsAt)&&Date.parse(startsAt)<Date.parse(endsAt));
 return {eventId,name,startsAt,endsAt,location,assignmentVersion,...(text(timeZone)?{timeZone}:{})};
}
function adminPath(eventId){
 check(id(eventId));return '/events/'+eventId+'/helpers';
}
export function accessCommand(event,helper,value){
 const reason=value.trim();
 if(reason.length<3||reason.length>500||/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(reason))throw new Error('Enter a reason of 3 to 500 characters on one line.');
 check(helper.assigned||event.status==='open');
 check(id(helper.identityId)&&Number.isSafeInteger(helper.version)&&helper.version>=0);
 return {path:adminPath(event.eventId),body:{requestId:crypto.randomUUID(),identityId:helper.identityId,assigned:!helper.assigned,expectedVersion:helper.version,reason}};
}
export function scanCommand({eventId,assignmentVersion},{registrationId,version,status}){
 check(id(eventId)&&positive(assignmentVersion)&&id(registrationId)&&positive(version)&&['confirmed','checked_in'].includes(status));
 return {eventId,registrationId,path:base+'/'+eventId+'/registrations/'+registrationId+'/check-in',body:{requestId:crypto.randomUUID(),expectedVersion:version,assignmentVersion}};
}
export function createHelperApi(client){
 return {
  async helpers(eventId,signal){
   const {helpers}=await client.request(adminPath(eventId),{signal});
   unique(helpers,'identityId');
   return helpers.map(({identityId,displayName,assigned,version})=>{
    check(text(displayName)&&typeof assigned==='boolean'&&(positive(version)||!assigned&&version===0));
    return {identityId,displayName,assigned,version};
   });
  },
  async list(signal){
   const {events}=await client.request(base,{signal});
   unique(events,'eventId');
   return events.map(summary);
  },
  async roster({eventId,assignmentVersion},signal){
   check(id(eventId)&&positive(assignmentVersion));
   const result=await client.request(base+'/'+eventId+'?assignmentVersion='+assignmentVersion,{signal});
   const event=summary(result.event);
   check(event.eventId===eventId&&event.assignmentVersion===assignmentVersion);
   unique(result.attendees,'registrationId');
   const attendees=result.attendees.map(({registrationId,displayName,ticketName,status,version,recordedName})=>{
    check(text(displayName)&&text(ticketName)&&['confirmed','checked_in'].includes(status)&&positive(version));
    check(recordedName===undefined||text(recordedName));
    return {registrationId,displayName,ticketName,status,version,...(recordedName?{recordedName}:{})};
   });
   return {event,attendees};
  },
  async save({path,body,eventId,registrationId},signal){
   const receipt=await client.request(path,{method:'POST',body,signal});
   check(receipt.requestId===body.requestId&&typeof receipt.replayed==='boolean');
   if(registrationId)check(receipt.eventId===eventId&&receipt.registrationId===registrationId&&typeof receipt.alreadyCheckedIn==='boolean');
   else check(receipt.identityId===body.identityId&&receipt.assigned===body.assigned&&receipt.version===body.expectedVersion+1);
   return receipt;
  }
 };
}
