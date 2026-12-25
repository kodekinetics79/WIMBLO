import {createHmac,randomUUID,timingSafeEqual} from 'node:crypto';
import {refuse} from './fundraisingRules.js';
import {z} from 'zod';
import {PERSISTENCE_CODES,canonicalJson,persistenceFail,sha256} from '../persistence/contract.js';
import {checkGiftReceipts} from './fundraisingReceiptCheck.js';
import {assertCents,assertIsoDate,assertUuid,normalizeGiftInput} from './fundraisingRules.js';
import {readPeopleCsv} from '../../shared/peopleCsvMapping.js';
import {listGiftImports,reconcileGiftImport} from './fundraisingImportHistory.js';
import {findLikelyDuplicates,inspectGiftImport,postGiftImport} from './fundraisingImportLedger.js';

const fail=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const conflict=message=>persistenceFail(PERSISTENCE_CODES.CONFLICT,message);
const denied=()=>persistenceFail(PERSISTENCE_CODES.ISOLATION,'Gift imports require an active owner or administrator and writable Fundraising and Core.');
const receiptHeader='external_ref,party_id,gift_date,amount_cents,currency,receipt_number,issue_date,receipt_status'.split(',');
const giftHeader='external_ref,party_id,gift_date,amount_cents,currency,payment_method,designation_id,pledge_id,receipt_status'.split(',');
const giftCampaignHeader=[...giftHeader,'campaign_id'];
const giftSplitHeader=[...giftCampaignHeader,'split_allocations'];
const preview=z.object({source:z.string().min(1).max(65536),expectedCount:z.number().int().min(1).max(100),
 expectedCents:z.number().int().min(1).max(100*1_000_000_000_000)}).strict();
const commit=preview.extend({reviewToken:z.string().regex(/^[0-9a-f]{64}$/)}).strict();
const batchId=z.string().uuid().transform(id=>id.toLowerCase());
const pageNumber=z.string().regex(/^(0|[1-9]\d{0,5})$/).transform(Number);
const historyQuery=z.object({
 limit:pageNumber.pipe(z.number().min(1).max(25)).optional(),
 offset:pageNumber.pipe(z.number().max(100000)).optional(),
 batchId:batchId.optional()
}).strict();
const currencies=new Set(Intl.supportedValuesOf('currency'));
const equalToken=(a,b)=>typeof b==='string'&&/^[0-9a-f]{64}$/.test(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));

// Both formats share the same independent controls and monetary facts.
export function parseGiftImport(input,today){return parseFile(input,today,giftHeader);}
export function parseReceiptCheck(input,today){return parseFile(input,today,receiptHeader);}

function parseFile(input,today,header){
 const parsed=preview.safeParse(input);
 if(!parsed.success)fail('Supply a CSV, 1 to 100 gifts and the expected total in whole cents.');
 const {source,expectedCount,expectedCents}=parsed.data;
 if(Buffer.byteLength(source)>65536)fail('Gift files must be 64 KiB or smaller.');
 if(/(^|\n)\n|\r(?!\n)/.test(source.replace(/^\uFEFF/,'').replaceAll('\r\n','\n')))fail('Remove empty rows or invalid line endings.');
 let matrix;
 try{({matrix}=readPeopleCsv(source));}catch{fail('Check the CSV encoding, quotes and field lengths.');}
 if(header===giftHeader){
  if(matrix[0].length===giftCampaignHeader.length)header=giftCampaignHeader;
  else if(matrix[0].length===giftSplitHeader.length)header=giftSplitHeader;
 }
 if(matrix[0].length!==header.length||header.some((key,i)=>matrix[0][i]!==key))fail('Use the exact gift template header and column order.');
 if(matrix.length!==expectedCount+1)fail('The CSV row count differs from the expected number of gifts.');
 const seen=new Set(),numbers=new Set();
 let total=0,currency;
 const gifts=matrix.slice(1).map((fields,index)=>{
  const error=message=>fail('Row '+(index+2)+'. '+message);
  if(fields.length!==header.length||fields.some(value=>value.trim()!==value||/[\r\n]/.test(value)))error('Check column count and remove padding or line breaks.');
  const [externalRef,partyId,giftDate,cents,code]=fields;
  if(!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(externalRef)||seen.has(externalRef))error('Supply a unique external reference.');
  seen.add(externalRef);
  if(!/^[1-9]\d{0,12}$/.test(cents))error('Amounts must be positive whole cents without leading zeros.');
  if(partyId!==partyId.toLowerCase())error('Use lowercase donor IDs.');
  if(currency===undefined){
   if(!currencies.has(code)||new Intl.NumberFormat('en',{style:'currency',currency:code}).resolvedOptions().maximumFractionDigits!==2)
    error('Gift imports require a two-decimal currency.');
   currency=code;
  }
  if(code!==currency)error('Use one currency per file.');
  if(giftDate>today)error('Future gifts cannot be imported.');
  const amountCents=Number(cents);
  total+=amountCents;
  try{
   if(header===receiptHeader){
    const [receiptNumber,issueDate,receiptStatus]=fields.slice(5);
    assertCents(amountCents,'Gift amount');
    assertUuid(partyId,'Donor ID');
    assertIsoDate(giftDate,'Gift date');
    assertIsoDate(issueDate,'Receipt date');
    if(issueDate<giftDate||issueDate>today)fail('Receipt date must fall between the gift date and today.');
    if(!['issued','voided'].includes(receiptStatus))fail('Use issued or voided for the receipt status.');
    if(!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,39}$/.test(receiptNumber)||numbers.has(receiptNumber))fail('Supply a unique receipt number.');
    numbers.add(receiptNumber);
    return {externalRef,partyId,giftDate,amountCents,currency,receiptNumber,issueDate,receiptStatus};
   }
   const [paymentMethod,designationId,pledgeId,receipt,campaignId='',split='']=fields.slice(5);
   if(receipt!=='none')fail('Only gifts with receipt_status set to none can be imported.');
   if(!['cash','check','credit_card','ach'].includes(paymentMethod))fail('Unsupported payment method.');
   if([designationId,pledgeId,campaignId].some(id=>id!==id.toLowerCase()))fail('Use lowercase record IDs.');
   let allocations=[{designationId,amountCents}];
   if(split){
    if(designationId||pledgeId)fail('Leave designation_id and pledge_id blank for split allocations.');
    allocations=split.split(';').map(part=>{
     const match=/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([1-9]\d{0,12})$/.exec(part);
     if(!match)fail('Use lowercase designation IDs and positive whole cents separated by a colon; separate allocations with semicolons.');
     return {designationId:match[1],amountCents:Number(match[2])};
    });
    if(allocations.length<2)fail('Use at least two designations for split allocations.');
   }
   return normalizeGiftInput({externalRef,partyId,giftDate,amountCents,currency,giftType:'cash',paymentMethod,
    giftKind:pledgeId?'pledge_payment':'one_time',pledgeId:pledgeId||null,campaignId:campaignId||null,allocations});
  }catch(err){if(err.code===PERSISTENCE_CODES.INVALID)error(err.message);throw err;}
 });
 if(total!==expectedCents)fail('The CSV total differs from the expected cents.');
 return gifts;
}

async function guard(db,auth,moduleService,auditService){
 const {tenantId,identityId,membership}=auth;
 // Serialize with the team editor, lifecycle transitions and other imports before reading the source ledger.
 for(const namespace of ['membership','module','gift-import']){
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('wimblo:' || $2::text || ':' || $1::text,0))",[tenantId,namespace]);
 }
 await auditService.assertActor(db,tenantId,identityId,auth);
 const {rows:[actor]}=await db.query('SELECT public.wimblo_crm_customization_role($2::uuid) AS role FROM fundraising_settings WHERE tenant_id=$1 FOR SHARE',[tenantId,identityId]);
 if(!actor)refuse('Configure Fundraising before importing gifts.');
 if(actor.role!==membership.role)denied();
 for(const code of ['fundraising','core']){
  if(!(await moduleService.authorize({tenantId,code,action:'write'},db))?.allowed)denied();
 }
}

export function installGiftImportRoutes(app,{tenantPool,moduleService,auditService,reviewSecret,clock=()=>new Date(),
 requireTenantSession,requireCsrf,requireRecentAuthentication}){
 if(!tenantPool?.withTransaction||!auditService?.assertActor||!auditService?.recordInTransaction||
  !moduleService?.authorize||typeof reviewSecret!=='string'||reviewSecret.length<32)throw new TypeError('Gift import dependencies missing.');
 const history='/api/fundraising/gift-imports';
 app.post(history+'/receipt-check',requireTenantSession,requireCsrf,requireRecentAuthentication,async(req,res)=>{
  const auth=req.productionSession;
  if(!['owner','admin'].includes(auth?.membership?.role))denied();
  const {tenantId}=auth;
  const result=await tenantPool.withTransaction(tenantId,async db=>{
   await guard(db,auth,moduleService,auditService);
   const rows=parseReceiptCheck(req.body,new Date(clock()).toISOString().slice(0,10));
   return checkGiftReceipts(db,{tenantId,rows});
  });
  res.json(result);
 });
 for(const detail of [false,true]){
  app.get(history+(detail?'/:batchId':''),requireTenantSession,requireRecentAuthentication,async(req,res)=>{
   const auth=req.productionSession;
   if(!['owner','admin'].includes(auth?.membership?.role))denied();
   const filter=detail?batchId.safeParse(req.params.batchId):historyQuery.safeParse(req.query);
   if(!filter.success||detail&&Object.keys(req.query).length)fail('Check the batch ID and page limits.');
   const {tenantId}=auth;
   const result=await tenantPool.withTransaction(tenantId,async db=>{
    await guard(db,auth,moduleService,auditService);
    return detail?reconcileGiftImport(db,{tenantId,batchId:filter.data})
     :listGiftImports(db,{tenantId,limit:10,offset:0,...filter.data});
   });
   res.json(result);
  });
 }
 for(const posting of [false,true]){
  app.post('/api/fundraising/gift-imports/'+(posting?'commit':'preview'),requireTenantSession,requireCsrf,requireRecentAuthentication,async(req,res)=>{
   const auth=req.productionSession;
   if(!['owner','admin'].includes(auth?.membership?.role))denied();
   const {tenantId,identityId}=auth;
   const parsed=(posting?commit:preview).safeParse(req.body);
   if(!parsed.success)fail('Supply the exact CSV, gift count and total cents, and confirm a valid review before posting.');
   const {reviewToken:provided,...input}=parsed.data;
   const stamp=new Date(clock()).toISOString(),sourceHash=sha256(input.source);
   const result=await tenantPool.withTransaction(tenantId,async db=>{
    await guard(db,auth,moduleService,auditService);
    const gifts=parseGiftImport(input,stamp.slice(0,10));
    const {rows:[prior]}=await db.query(
     'SELECT actor_identity_id,review_token,summary FROM fundraising_gift_imports WHERE tenant_id=$1 AND source_sha256=$2',[tenantId,sourceHash]);
    if(prior){
     if(prior.actor_identity_id!==identityId||posting&&!equalToken(provided,prior.review_token))
      refuse('This source has already been posted. Check the original batch.');
     return {...prior.summary,replayed:true};
    }
    const references=await inspectGiftImport(db,{tenantId,gifts});
    const review={committed:false,count:gifts.length,totalCents:input.expectedCents,currency:gifts[0].currency,receiptCount:0,...references};
    const reviewToken=createHmac('sha256',reviewSecret).update(canonicalJson({tenantId,identityId,sourceHash,review,version:1})).digest('hex');
    if(!posting)return {...review,duplicates:await findLikelyDuplicates(db,{tenantId,gifts}),reviewToken};
    if(!equalToken(provided,reviewToken))conflict('Gift details changed. Review the file again before posting.');
    const batchId=randomUUID();
    const giftIds=await postGiftImport(db,{tenantId,identityId,gifts,batchId,auth,auditService,stamp});
    const summary={...review,reviewToken,committed:true,replayed:false,batchId,giftIds};
    await db.query(
     'INSERT INTO fundraising_gift_imports(tenant_id,batch_id,actor_identity_id,source_sha256,review_token,summary,created_at) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7)',
     [tenantId,batchId,identityId,sourceHash,reviewToken,JSON.stringify(summary),stamp]);
    await auditService.recordInTransaction(db,{tenantId,actorIdentityId:identityId,auditSession:auth,transactionKey:batchId,
     action:'financial.gift_import.committed',targetType:'gift_import',targetId:batchId,
     details:{count:review.count,totalCents:review.totalCents,currency:review.currency,receiptCount:0}});
    return summary;
   });
   res.status(posting&&!result.replayed?201:200).json(result);
  });
 }
}
