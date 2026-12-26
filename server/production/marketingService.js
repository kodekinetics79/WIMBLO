import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {
 createMarketingAccess,marketingDirectory,marketingHistory,marketingOnce,readMarketingContact,recordMarketingDecision
} from './marketingRepository.js';
import {requireUnmerged} from './partyGroup.js';

// A yes is never taken while the person is held, so lifting the hold cannot make them reachable by itself.
export const HELD_REFUSAL='This person is marked do not contact. Allow contact again on their record before recording a yes.';

const decisions={
 grant:{allowed:c=>c.active&&c.primary&&!c.suppressed&&c.consent!=='granted',audit:'marketing.contact_granted'},
 withdraw:{allowed:c=>!c.suppressed&&c.consent!=='withdrawn',audit:'marketing.contact_withdrawn'},
 suppress:{allowed:c=>!c.suppressed,audit:'marketing.contact_suppressed'},
 release:{allowed:c=>c.active&&c.suppressed,audit:'marketing.contact_released'}
};

export function createMarketingService(options){
 const access=createMarketingAccess(options);
 function decide({auth,contactId,body}){
  return access(auth,true,ctx=>marketingOnce(ctx,{operation:'marketing-contact-decision',contactId,body},async()=>{
   const {requestId,expectedVersion,contactVersion,partyVersion,action}=body;
   if(!Object.hasOwn(decisions,action))persistenceFail(C.INVALID,'Unknown marketing decision.');
   const contact=await readMarketingContact(ctx,contactId,true);
   if(contact.version!==expectedVersion||contact.contactVersion!==contactVersion||contact.partyVersion!==partyVersion){
    persistenceFail(C.CONFLICT,'This email contact changed. Reload before continuing.');
   }
   const decision=decisions[action];
   // An earlier record's address can only be closed off. Permission is given on the current record.
   if(action==='grant'||action==='release')await requireUnmerged(ctx.db,ctx.tenantId,contact.partyId);
   if(action==='grant'&&contact.held)persistenceFail(C.CONFLICT,HELD_REFUSAL,{refusal:HELD_REFUSAL});
   if(!decision.allowed(contact))persistenceFail(C.CONFLICT,'This decision is unavailable for the current email contact.');
   const version=contact.version+1;
   await recordMarketingDecision(ctx,contact,body,version);
   await ctx.audit(requestId,decision.audit,'marketing_contact',contactId,{version,contactVersion,partyVersion});
   return {contactId,version,action};
  }));
 }

 return Object.freeze({
  list:({auth,q='',page=1})=>access(auth,false,ctx=>marketingDirectory(ctx,q,page)),
  get:({auth,contactId,page=1})=>access(auth,false,ctx=>marketingHistory(ctx,contactId,page)),
  decide
 });
}
