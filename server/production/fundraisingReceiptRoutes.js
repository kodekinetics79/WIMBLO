import {z} from 'zod';
import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';

// Receipt routes of the fundraising pack (plan section 3). They are installed on a router mounted at /api/fundraising.
// Guards come from the caller: guards.read is an array of middleware, guards.write(roles) returns one.

const STAFF_ROLES=Object.freeze(['owner','admin','staff']);
const ADMIN_ROLES=Object.freeze(['owner','admin']);
const OWNER_ROLES=Object.freeze(['owner']);

const uuid=z.string().uuid();
const version=z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const text=z.string().trim().min(1).max(2000);
const day=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value=>{const parsed=new Date(`${value}T00:00:00Z`);return !Number.isNaN(parsed.getTime())&&parsed.toISOString().slice(0,10)===value;},'Use an actual valid calendar date.');
const extras={
  noncashDescription:text.optional(),benefitsDescription:text.optional(),benefitValueCents:z.number().int().min(0).max(1e12).optional(),
  benefitsAssessment:z.enum(['None provided','Provided']).optional(),revenueClassification:z.enum(['Contribution','Exchange payment']).optional()
};

const profileSchema=z.object({
  organizationName:z.string().trim().min(1).max(250),address:text,taxIdentifier:z.string().trim().min(1).max(100),signatureLabel:z.string().trim().min(1).max(250),
  customFooter:z.string().max(4000),approved:z.literal(true),expectedProfileVersion:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
}).strict();
const policySchema=z.object({
  expectedVersion:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),jurisdictionCode:z.string().regex(/^[A-Z]{2}(-[A-Z0-9]{1,3})?$/),receiptWording:z.string().trim().min(1).max(4000),
  statementWording:z.string().trim().min(1).max(4000),statementTitle:z.string().trim().min(1).max(120),includeReceiptedGifts:z.boolean(),effectiveFrom:day,
  approvalReference:z.string().trim().min(1).max(200),approved:z.literal(true)
}).strict();
const prepareSchema=z.object({giftId:uuid,profileVersion:version,...extras}).strict();
const issueSchema=z.object({
  expectedVersion:version,snapshotSha256:z.string().regex(/^[a-f0-9]{64}$/),issueDate:day,channel:z.literal('print'),printed:z.literal(true),handSigned:z.literal(true)
}).strict();
const voidSchema=z.object({expectedVersion:version,reason:text}).strict();
const reissueSchema=z.object({reason:text,profileVersion:version,...extras}).strict();
const listSchema=z.object({
  status:z.enum(['prepared','issued','voided']).optional(),partyId:uuid.optional(),giftId:uuid.optional(),limit:z.string().regex(/^\d{1,3}$/).optional()
}).strict();

// Annual employee receipts (migration 24). Same strictness: no tenant, actor, number, status or gift list is ever accepted from the client.
const year=z.string().regex(/^\d{4}$/).transform(Number).refine(value=>value>=1900&&value<=9998,'Use a four-digit calendar year.');
const currency=z.string().regex(/^[A-Z]{3}$/);
const annualPreviewSchema=z.object({partyId:uuid,calendarYear:year,currency:currency.optional()}).strict();
const annualListSchema=z.object({
  status:z.enum(['prepared','issued','voided']).optional(),partyId:uuid.optional(),calendarYear:year.optional(),limit:z.string().regex(/^\d{1,3}$/).optional(),
  cursor:z.string().regex(/^[A-Za-z0-9_-]{1,1000}$/).optional()
}).strict();
const annualPrepareSchema=z.object({partyId:uuid,calendarYear:z.number().int().min(1900).max(9998),currency:currency.optional(),profileVersion:version}).strict();
const annualIssueSchema=z.object({
  expectedVersion:version,preparationDigest:z.string().regex(/^[a-f0-9]{64}$/),issueDate:day,channel:z.literal('print'),printed:z.literal(true),handSigned:z.literal(true)
}).strict();
const annualReissueSchema=z.object({expectedVersion:version,reason:text,profileVersion:version}).strict();
const ANNUAL_METHODS=['previewAnnualReceipt','prepareAnnualReceipt','listAnnualReceipts','getAnnualReceipt','issueAnnualReceipt','voidAnnualReceipt','reissueAnnualReceipt'];

// The address is never typed: the sender confirms the contact on file.
const emailSchema=z.object({contactId:uuid,contactVersion:z.number().int().positive()}).strict();

// Giving statements (migration 79).
const statementShape={partyId:uuid,basis:z.enum(['calendar','fiscal']),year:z.number().int().min(1900).max(9998)};
const statementPreviewSchema=z.object(statementShape).strict();
const statementIssueSchema=z.object({requestId:uuid,...statementShape,previewSha256:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
const voidReason={reasonCode:z.enum(['gift_changed','recipient_error','wording_error','other']),note:z.string().trim().max(500).optional()};
const statementVoidSchema=z.object(voidReason).strict();
const statementReissueSchema=statementIssueSchema.extend(voidReason).strict();
const statementListSchema=z.object({partyId:uuid.optional(),year:year.optional(),status:z.enum(['issued','voided']).optional(),cursor:z.string().regex(/^[A-Za-z0-9_-]{1,1000}$/).optional()}).strict();
const STATEMENT_METHODS=['previewStatement','listStatements','getStatement','issueStatement','voidStatement','reissueStatement'];

// Reconciliation export: the period only. The tenant and the person come from the session.
const reconciliationSchema=z.object({basis:z.enum(['calendar','fiscal']),year:z.number().int().min(1900).max(9998),month:z.number().int().min(1).max(12).optional()}).strict();

const parse=(schema,value,message='Request is invalid.')=>{
  const result=schema.safeParse(value);
  if(!result.success)persistenceFail(PERSISTENCE_CODES.INVALID,message);
  return result.data;
};
const parseAnnualList=query=>{
  const {limit,...rest}=parse(annualListSchema,query??{},'Annual receipt query is invalid.');
  if(limit===undefined)return rest;
  const take=Number(limit);
  if(take<1||take>100)persistenceFail(PERSISTENCE_CODES.INVALID,'Limit must be between 1 and 100.');
  return {...rest,limit:take};
};
const parseId=value=>parse(uuid,value,'Receipt ID must be a UUID.');
const parseList=query=>{
  const {limit,...rest}=parse(listSchema,query??{},'Receipt query is invalid.');
  if(limit===undefined)return rest;
  const take=Number(limit);
  if(take<1||take>100)persistenceFail(PERSISTENCE_CODES.INVALID,'Limit must be between 1 and 100.');
  return {...rest,limit:take};
};
// Tenant, role and actor identity come from the authenticated session only; bodies and queries can never supply them.
const context=req=>({tenantId:req.productionSession.tenantId,actorRole:req.productionSession.membership.role,actorIdentityId:req.productionSession.identityId});

export function installFundraisingReceiptRoutes(router,{receiptService,annualReceiptService,statementService,reconciliationService,documentService,guards}={}){
  if(!router||typeof router.get!=='function'||typeof router.post!=='function')throw new TypeError('Fundraising receipt routes require an Express router.');
  for(const method of ['getReceiptProfile','approveReceiptProfile','getReceiptPolicy','approveReceiptPolicy','listReceipts','getReceipt','prepareReceipt','issueReceipt','voidReceipt','reissueReceipt']){
    if(!receiptService||typeof receiptService[method]!=='function')throw new TypeError(`Fundraising receipt routes require receiptService.${method}.`);
  }
  if(annualReceiptService!==undefined)for(const method of ANNUAL_METHODS){
    if(!annualReceiptService||typeof annualReceiptService[method]!=='function')throw new TypeError(`Fundraising receipt routes require annualReceiptService.${method}.`);
  }
  if(statementService!==undefined)for(const method of STATEMENT_METHODS){
    if(!statementService||typeof statementService[method]!=='function')throw new TypeError(`Fundraising receipt routes require statementService.${method}.`);
  }
  if(!guards||!Array.isArray(guards.read)||!guards.read.length||typeof guards.write!=='function')throw new TypeError('Fundraising receipt routes require guards.read and guards.write(roles).');
  if(reconciliationService!==undefined&&(typeof reconciliationService?.exportReconciliation!=='function'||typeof guards.export!=='function'))throw new TypeError('Fundraising receipt routes require reconciliationService.exportReconciliation and guards.export(roles).');
  if(documentService!==undefined&&(typeof documentService?.downloadPdf!=='function'||typeof guards.export!=='function'))throw new TypeError('Fundraising receipt routes require documentService.downloadPdf and guards.export(roles).');
  const read=guards.read;
  const staff=guards.write(STAFF_ROLES),admin=guards.write(ADMIN_ROLES),owner=guards.write(OWNER_ROLES);
  if(!Array.isArray(staff)||!staff.length||!Array.isArray(admin)||!admin.length)throw new TypeError('guards.write(roles) must return a non-empty middleware array.');

  router.get('/receipt-profile',...read,async(req,res)=>res.json({profile:await receiptService.getReceiptProfile(context(req))}));
  router.post('/receipt-profile',...admin,async(req,res)=>res.status(201).json({profile:await receiptService.approveReceiptProfile({...parse(profileSchema,req.body),...context(req)})}));
  router.get('/receipt-policy',...read,async(req,res)=>res.json(await receiptService.getReceiptPolicy(context(req))));
  router.post('/receipt-policy',...owner,async(req,res)=>res.status(201).json({policy:await receiptService.approveReceiptPolicy({...parse(policySchema,req.body),...context(req)})}));
  router.get('/receipts',...read,async(req,res)=>res.json({receipts:await receiptService.listReceipts({...parseList(req.query),...context(req)})}));
  router.get('/receipts/:receiptId',...read,async(req,res)=>res.json({receipt:await receiptService.getReceipt({receiptId:parseId(req.params.receiptId),...context(req)})}));
  router.post('/receipts',...staff,async(req,res)=>res.status(201).json({receipt:await receiptService.prepareReceipt({...parse(prepareSchema,req.body),...context(req)})}));
  router.post('/receipts/:receiptId/issue',...staff,async(req,res)=>{
    const receiptId=parseId(req.params.receiptId);
    res.json({receipt:await receiptService.issueReceipt({...parse(issueSchema,req.body),receiptId,...context(req)})});
  });
  router.post('/receipts/:receiptId/void',...staff,async(req,res)=>{
    const receiptId=parseId(req.params.receiptId);
    res.json({receipt:await receiptService.voidReceipt({...parse(voidSchema,req.body),receiptId,...context(req)})});
  });
  router.post('/receipts/:receiptId/reissue',...staff,async(req,res)=>{
    const receiptId=parseId(req.params.receiptId);
    res.status(201).json({receipt:await receiptService.reissueReceipt({...parse(reissueSchema,req.body),receiptId,...context(req)})});
  });
  if(documentService){
    const download=guards.export(STAFF_ROLES);
    for(const [path,kind] of [['receipts','receipt'],['annual-receipts','annual_receipt'],['statements','statement']]){
      router.post(`/${path}/:documentId/pdf`,...download,async(req,res)=>{
        const file=await documentService.downloadPdf({kind,documentId:parse(uuid,req.params.documentId,'Document ID must be a UUID.'),...context(req),auditSession:req.productionSession});
        res.set({'Content-Type':'application/pdf','Cache-Control':'no-store','X-Content-SHA256':file.contentSha256,'Content-Disposition':`attachment; filename="${file.filename}"`}).send(file.content);
      });
    }
  }
  if(documentService?.emailEnabled){
    const send=guards.export(STAFF_ROLES);
    for(const [path,kind] of [['receipts','receipt'],['annual-receipts','annual_receipt']]){
      const what=req=>({kind,documentId:parse(uuid,req.params.documentId,'Document ID must be a UUID.'),...context(req)});
      // Shown to the sender to confirm before anything leaves.
      router.get(`/${path}/:documentId/email`,...read,async(req,res)=>res.set('Cache-Control','no-store').json(await documentService.recipient(what(req))));
      router.post(`/${path}/:documentId/email`,...send,async(req,res)=>{
        try{res.json(await documentService.email({...what(req),...parse(emailSchema,req.body),auditSession:req.productionSession}));}
        catch(error){
          // The general handler hides server errors, and the sender has to know whether it may have gone out.
          const delivery=error?.detail?.delivery;
          if(!delivery)throw error;
          res.status(503).json({code:delivery==='refused'?'EMAIL_NOT_SENT':'EMAIL_UNCONFIRMED',error:error.message});
        }
      });
    }
  }
  if(reconciliationService){
    router.post('/reconciliation-export',...guards.export(ADMIN_ROLES),async(req,res)=>res.json(await reconciliationService.exportReconciliation({...parse(reconciliationSchema,req.body),...context(req),auditSession:req.productionSession})));
  }
  if(statementService){
    const parseStatementId=value=>parse(uuid,value,'Statement ID must be a UUID.');
    const answer=(res,result)=>res.status(result.replayed?200:201).json(result);
    // Preview reads only; it is a POST so that donor choices stay out of request logs.
    router.post('/statements/preview',...guards.write(['owner','admin','staff','viewer']),async(req,res)=>res.json(await statementService.previewStatement({...parse(statementPreviewSchema,req.body),...context(req)})));
    router.get('/statements',...read,async(req,res)=>res.json(await statementService.listStatements({...parse(statementListSchema,req.query??{},'Statement query is invalid.'),...context(req)})));
    router.get('/statements/:statementId',...read,async(req,res)=>res.json(await statementService.getStatement({statementId:parseStatementId(req.params.statementId),...context(req)})));
    router.post('/statements',...staff,async(req,res)=>answer(res,await statementService.issueStatement({...parse(statementIssueSchema,req.body),...context(req)})));
    router.post('/statements/:statementId/void',...staff,async(req,res)=>{
      const statementId=parseStatementId(req.params.statementId);
      res.json({statement:await statementService.voidStatement({...parse(statementVoidSchema,req.body),statementId,...context(req)})});
    });
    router.post('/statements/:statementId/reissue',...staff,async(req,res)=>{
      const statementId=parseStatementId(req.params.statementId);
      answer(res,await statementService.reissueStatement({...parse(statementReissueSchema,req.body),statementId,...context(req)}));
    });
  }
  if(annualReceiptService){
    const parseAnnualId=value=>parse(uuid,value,'Annual receipt ID must be a UUID.');
    // The static preview route is registered before the id route so that "preview" is never read as an id.
    router.get('/annual-receipts/preview',...read,async(req,res)=>res.json(await annualReceiptService.previewAnnualReceipt({...parse(annualPreviewSchema,req.query??{},'Annual receipt preview query is invalid.'),...context(req)})));
    router.get('/annual-receipts',...read,async(req,res)=>res.json(await annualReceiptService.listAnnualReceipts({...parseAnnualList(req.query),...context(req)})));
    router.get('/annual-receipts/:annualReceiptId',...read,async(req,res)=>res.json({annualReceipt:await annualReceiptService.getAnnualReceipt({annualReceiptId:parseAnnualId(req.params.annualReceiptId),...context(req)})}));
    router.post('/annual-receipts',...staff,async(req,res)=>res.status(201).json({annualReceipt:await annualReceiptService.prepareAnnualReceipt({...parse(annualPrepareSchema,req.body),...context(req)})}));
    router.post('/annual-receipts/:annualReceiptId/issue',...staff,async(req,res)=>{
      const annualReceiptId=parseAnnualId(req.params.annualReceiptId);
      res.json({annualReceipt:await annualReceiptService.issueAnnualReceipt({...parse(annualIssueSchema,req.body),annualReceiptId,...context(req)})});
    });
    router.post('/annual-receipts/:annualReceiptId/void',...staff,async(req,res)=>{
      const annualReceiptId=parseAnnualId(req.params.annualReceiptId);
      res.json({annualReceipt:await annualReceiptService.voidAnnualReceipt({...parse(voidSchema,req.body),annualReceiptId,...context(req)})});
    });
    router.post('/annual-receipts/:annualReceiptId/reissue',...staff,async(req,res)=>{
      const annualReceiptId=parseAnnualId(req.params.annualReceiptId);
      res.status(201).json({annualReceipt:await annualReceiptService.reissueAnnualReceipt({...parse(annualReissueSchema,req.body),annualReceiptId,...context(req)})});
    });
  }
  return router;
}
