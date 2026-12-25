import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {resolveParty} from './partyGroup.js';

// Which sections a person's page has. The role list matches, or is stricter than, what each module's own endpoint
// enforces; those endpoints remain the real control. A section the role may not read is left out entirely.
const READERS=['owner','admin','staff','viewer'],STAFF=['owner','admin','staff'],ADMINS=['owner','admin'];
const SECTIONS=[
 ['overview','core',READERS],['timeline','core',READERS],['sales','sales',READERS],['giving','fundraising',READERS],['grants','grants',READERS,'organization'],
 ['events','events',READERS],['volunteering','volunteer',READERS],['memberships','membership',STAFF],
 // Owners and administrators only: the roles cannot tell a caseworker from a fundraiser.
 ['service','service',ADMINS],['payments','payments',ADMINS],['marketing','marketing',STAFF]
];
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A module that was turned on and is now paused or off is `unavailable`, even where it still allows export-style
// reads. One that was never turned on (no enabledAt) is left out. No counts, ever.
export function personSections(role,modules,partyType){
 return SECTIONS.filter(([,,roles,only])=>roles.includes(role)&&(!only||only===partyType)).flatMap(([key,code])=>{
  const found=modules.find(item=>item.code===code);
  if(found?.state==='enabled')return [{key,state:'available'}];
  return found?.enabledAt?[{key,state:'unavailable'}]:[];
 });
}

export function installPersonSectionRoutes(app,{tenantPool,moduleService,requireTenantSession}={}){
 if(!tenantPool||!moduleService||typeof requireTenantSession!=='function')throw new TypeError('Person section routes require a tenant pool, a module service and a tenant session.');
 app.get('/api/crm/parties/:partyId/sections',requireTenantSession,async(req,res)=>{
  const {tenantId,membership}=req.productionSession,role=membership?.role;
  // Role and Core are checked before the lookup, so a refusal says nothing about whether the record exists.
  if(!READERS.includes(role))persistenceFail(PERSISTENCE_CODES.ISOLATION,'An authorized CRM read role is required.');
  const modules=await moduleService.list(tenantId);
  if(!modules.find(item=>item.code==='core')?.capabilities.includes('read'))return res.status(403).json({error:'Capability is unavailable for this action.',code:'MODULE_UNAVAILABLE',module:'core'});
  const requestedPartyId=String(req.params.partyId).toLowerCase();
  if(!UUID.test(requestedPartyId))persistenceFail(PERSISTENCE_CODES.INVALID,'Party ID is invalid.');
  const found=await tenantPool.withTenantSession(tenantId,session=>resolveParty(session,tenantId,requestedPartyId));
  if(!found)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Party was not found.');
  res.json({party:{partyId:found.survivorId,requestedPartyId,merged:found.merged},sections:personSections(role,modules,found.partyType)});
 });
}
