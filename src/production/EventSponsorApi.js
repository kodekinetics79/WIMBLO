import {formatSalesAmount,isSalesCurrency,parseSalesAmount} from '../../shared/salesMoney.js';
import {lower,resolveTerms} from '../../shared/organizationWording.js';

const id=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const text=value=>typeof value==='string'&&Boolean(value.trim());
const positive=value=>Number.isSafeInteger(value)&&value>0;
const money=value=>Number.isSafeInteger(value)&&value>=0&&value<=1e12;
const date=value=>typeof value==='string'&&/^\d{4}-\d\d-\d\d$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
const distinct=values=>new Set(values).size===values.length;
const normalize=label=>label.trim().normalize('NFC').toLowerCase();
function check(ok,message='Could not verify sponsorship details.'){if(!ok)throw new Error(message);}
function label(value,what,min=1,max=160){
 const part=String(value??'').trim();
 check(part.length>=min&&part.length<=max&&!/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(part),
  'Enter '+min+' to '+max+' characters on one line for '+what+'.');
 return part;
}
function base({eventId}){check(id(eventId));return '/events/'+eventId+'/sponsorships';}
export function amount(currency,cents){return currency+' '+formatSalesAmount(cents,currency);}
export const available=sponsor=>sponsor.balanceCents-sponsor.reservedCents;

function verifyList(data){
 const {currency,sponsorships}=data;
 check(Array.isArray(sponsorships)&&(isSalesCurrency(currency)||currency===null&&!sponsorships.length));
 check(distinct(sponsorships.map(s=>s.sponsorshipId)));
 const live=new Set();
 for(const row of sponsorships){
  const {amountCents,receivedCents,reservedCents,balanceCents,benefits,links}=row;
  check(typeof row.organizationActive==='boolean'&&id(row.sponsorshipId)&&id(row.partyId)&&positive(row.version)&&text(row.title)&&text(row.displayName));
  check(row.recordedName===undefined||text(row.recordedName)&&id(row.personPartyId));
  check([amountCents,receivedCents,reservedCents,balanceCents].every(money)&&amountCents>0&&
   amountCents-receivedCents===balanceCents&&balanceCents>=reservedCents);
  check(Array.isArray(benefits)&&benefits.length>0&&benefits.length<=20&&benefits.every(b=>text(b.name)&&typeof b.completed==='boolean')&&
   distinct(benefits.map(b=>normalize(b.name))));
  check(Array.isArray(links));
  // The server owns the UTC cutoff. Verify the combined total without relying on the browser clock.
  let posted=0;
  for(const link of links){
   check(id(link.giftId)&&positive(link.giftVersion)&&['posted','voided','refunded'].includes(link.status)&&typeof link.linked==='boolean');
   check(date(link.giftDate)&&money(link.amountCents)&&link.amountCents>0);
   if(link.linked){
    check(!live.has(link.giftId));live.add(link.giftId);
    if(link.status==='posted')posted+=link.amountCents;
   }
  }
  check(posted===receivedCents+reservedCents);
 }
 return data;
}
function validGift(gift,sponsor){
 return id(gift?.giftId)&&positive(gift.version)&&date(gift.giftDate)&&positive(gift.amountCents)&&gift.amountCents<=available(sponsor)&&
  !sponsor.links.some(link=>link.linked&&link.giftId===gift.giftId);
}

export function sponsorCommand({event,access,action,currency,sponsor,index,link},fields={},terms=resolveTerms()){
 check(access.write&&(access.admin||action==='benefit')&&isSalesCurrency(currency));
 const requestId=crypto.randomUUID(),root=base(event);
 if(action==='create'){
  check(event.status==='open');
  check(id(fields.org?.partyId),`Choose an active ${lower(terms.organization.singular)} from the results.`);
  const title=label(fields.title,'the agreement title'),amountCents=parseSalesAmount(fields.amount,currency);
  check(money(amountCents)&&amountCents>0,'Enter a positive commitment up to 10000000000.00 with at most two decimal places.');
  const benefits=fields.benefits.map((v,i)=>label(v,'benefit '+(i+1)));
  check(benefits.length>0&&benefits.length<=20&&distinct(benefits.map(normalize)),'Enter 1 to 20 distinct benefits.');
  return {action,path:root,body:{requestId,title,partyId:fields.org.partyId,currency,amountCents,benefits}};
 }
 const {sponsorshipId,version:expectedVersion}=sponsor;
 check(id(sponsorshipId)&&positive(expectedVersion));
 check(action==='unlink'||sponsor.organizationActive===true,`This ${lower(terms.organization.singular)} is inactive. Only existing ${lower(terms.gift.singular)} links can be removed.`);
 const path=root+'/'+sponsorshipId,body={requestId,expectedVersion};
 if(action==='benefit'){
  check(Number.isInteger(index)&&sponsor.benefits[index]);
  return {action,sponsorshipId,path:path+'/benefits',body:{...body,index,completed:!sponsor.benefits[index].completed}};
 }
 if(action==='link'){
  check(validGift(fields.gift,sponsor),`Choose an eligible ${lower(terms.gift.singular)}.`);
  return {action,sponsorshipId,path:path+'/links',body:{...body,giftId:fields.gift.giftId,giftVersion:fields.gift.version}};
 }
 check(action==='unlink'&&link?.linked&&sponsor.links.includes(link));
 return {action,sponsorshipId,path:path+'/unlink',body:{...body,giftId:link.giftId,giftVersion:link.giftVersion,reason:label(fields.reason,'the reason',3,500)}};
}

export function verifySponsorSave(data,{action,body},result,terms=resolveTerms()){
 const row=data.sponsorships.find(s=>s.sponsorshipId===result.sponsorshipId);
 check(row&&row.version>=result.version);
 if(action==='create'){
  check(row.partyId===body.partyId&&data.currency===body.currency&&row.title===body.title&&row.amountCents===body.amountCents&&
   row.benefits.length===body.benefits.length&&row.benefits.every((b,i)=>b.name===body.benefits[i]));
 }
 if(row.version>result.version)return 'Change saved. Newer changes are shown below.';
 if(action==='benefit')check(row.benefits[body.index]?.completed===body.completed);
 if(action==='link'||action==='unlink'){
  const matching=row.links.filter(link=>link.giftId===body.giftId);
  check(matching.length&&matching.some(link=>link.linked)===(action==='link'));
 }
 return {create:'Sponsorship created.',benefit:'Benefit updated.',link:`${terms.gift.singular} linked.`,unlink:`${terms.gift.singular} unlinked.`}[action];
}

export function createSponsorApi(client){
 return {
  async list(event,signal){return verifyList(await client.request(base(event),{signal}));},
  async organizations(search,offset,signal){
   check(text(search)&&search.trim().length<=100,'Enter up to 100 characters.');
   const query=new URLSearchParams({search:search.trim(),type:'organization',limit:'8',offset:String(offset),excludeMerged:'true'});
   const {parties}=await client.request('/crm/parties?'+query,{signal});
   check(Array.isArray(parties)&&parties.length<=8&&distinct(parties.map(p=>p.partyId)));
   const organizations=parties.filter(p=>p.partyType==='organization'&&p.status==='active'&&!p.importRetiredAt&&id(p.partyId)&&text(p.displayName))
    .map(({partyId,displayName})=>({partyId,displayName}));
   return {organizations,next:parties.length===8};
  },
  async eligible(event,sponsor,offset,signal){
   check(sponsor.organizationActive===true&&id(sponsor.sponsorshipId)&&Number.isSafeInteger(offset)&&offset>=0);
   const result=await client.request(base(event)+'/'+sponsor.sponsorshipId+'/eligible-gifts?offset='+offset,{signal});
   const {gifts,nextOffset}=result;
   check(Array.isArray(gifts)&&gifts.length<=50&&distinct(gifts.map(g=>g.giftId))&&gifts.every(g=>validGift(g,sponsor)));
   check(nextOffset===null||gifts.length===50&&nextOffset===offset+50);
   return result;
  },
  async save({path,sponsorshipId,body},signal){
   const saved=await client.request(path,{method:'POST',body,signal});
   check(saved.requestId===body.requestId&&id(saved.sponsorshipId)&&(!sponsorshipId||saved.sponsorshipId===sponsorshipId)&&
    saved.version===(body.expectedVersion??0)+1&&typeof saved.replayed==='boolean');
   return saved;
  }
 };
}
