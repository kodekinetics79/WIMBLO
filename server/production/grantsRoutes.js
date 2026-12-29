import express from 'express';
import {z} from 'zod';
import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {MAX_MONEY_CENTS} from './fundraisingRules.js';
import {DOCUMENT_CATEGORIES,DOCUMENT_SOURCES,DOCUMENT_STATUSES,DOCUMENT_VISIBILITIES,GRANT_STAGES,MILESTONE_KINDS,OUTCOME_DIRECTIONS,OUTCOME_UNITS,OUTCOME_VALUE} from './grantsRules.js';
import {roleCheck} from './recentSignIn.js';

// Grants pack routes (plan section 4), one router at /api/grants. Guards mirror fundraising: reads need session, module read, any member role;
// writes need session, CSRF, recent authentication, module write, then the role list, so a disabled pack never reveals role detail.
const READ_ROLES=['owner','admin','staff','viewer'];
const WRITE_ROLES=['owner','admin','staff'];
const ADMIN_ROLES=['owner','admin'];

const uuid=z.string().uuid();
const realDate=value=>{const [year,month,day]=value.split('-').map(Number),check=new Date(Date.UTC(year,month-1,day));return check.getUTCFullYear()===year&&check.getUTCMonth()===month-1&&check.getUTCDate()===day;};
const date=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(realDate);
const version=z.number().int().min(1);
const money=z.number().int().min(0).max(MAX_MONEY_CENTS);
const award=z.number().int().min(1).max(MAX_MONEY_CENTS);
const text=max=>z.string().trim().min(1).max(max);
const note=max=>text(max).nullable().optional();
const reason=text(2000);
const currency=z.string().regex(/^[A-Z]{3}$/);
const sha256=z.string().regex(/^[0-9a-f]{64}$/);
const reminderDays=z.number().int().min(1).max(90).nullable().optional();
const stage=z.enum(GRANT_STAGES),kind=z.enum(MILESTONE_KINDS);

const createGrantSchema=z.object({
  funderPartyId:uuid,name:text(250),currency,requestedCents:money,applicationDeadline:date,stage:z.enum(['prospect','preparing']).optional(),externalRef:note(200),notes:note(8000)
}).strict();
const updateGrantSchema=z.object({
  expectedVersion:version,name:text(250).optional(),requestedCents:money.optional(),applicationDeadline:date.optional(),externalRef:note(200),notes:note(8000),funderPartyId:uuid.optional(),currency:currency.optional()
}).strict();
const stageSchema=z.object({
  expectedVersion:version,toStage:stage,reason:reason.optional(),submittedOn:date.optional(),decisionDate:date.optional(),awardedCents:award.optional(),awardPeriodStart:date.optional(),awardPeriodEnd:date.optional()
}).strict();
const reopenSchema=z.object({expectedVersion:version,toStage:z.enum(['preparing','submitted','awarded']),reason}).strict();
const awardSchema=z.object({expectedVersion:version,awardedCents:award,reason,awardPeriodStart:date.optional(),awardPeriodEnd:date.optional()}).strict();
const documentSchema=z.object({
  title:text(250),category:z.enum(DOCUMENT_CATEGORIES),docStatus:z.enum(DOCUMENT_STATUSES),evidenceDate:date,visibility:z.enum(DOCUMENT_VISIBILITIES).optional(),source:z.enum(DOCUMENT_SOURCES),
  objectId:text(200).optional(),objectRevision:version.optional(),externalLocation:text(2000).optional(),sha256:sha256.optional(),fileName:text(255).optional(),contentType:text(200).optional(),
  sizeBytes:z.number().int().min(0).optional(),supersedesDocumentId:uuid.optional()
}).strict().refine(body=>body.source==='object'
  ?body.objectId!==undefined&&body.objectRevision!==undefined&&body.externalLocation===undefined
  :body.externalLocation!==undefined&&body.sha256!==undefined&&body.objectId===undefined&&body.objectRevision===undefined);
const archiveSchema=z.object({expectedVersion:version,reason}).strict();
const milestoneCreateSchema=z.object({expectedGrantVersion:version,name:text(250),kind,dueDate:date,ownerIdentityId:uuid,reminderDaysBefore:reminderDays}).strict();
const milestoneUpdateSchema=z.object({expectedVersion:version,expectedGrantVersion:version,name:text(250).optional(),kind:kind.optional(),dueDate:date.optional(),ownerIdentityId:uuid.optional(),reminderDaysBefore:reminderDays}).strict();
const milestoneCompleteSchema=z.object({expectedVersion:version,expectedGrantVersion:version,completedOn:date,documentId:uuid,reference:text(2000),confirmed:z.literal(true)}).strict();
const reasonSchema=z.object({expectedVersion:version,reason}).strict();
const giftLinkSchema=z.object({giftId:uuid,expectedGiftVersion:version,expectedGrantVersion:version}).strict();

const outcomeValue=z.string().regex(OUTCOME_VALUE);
const expenditureSchema=z.object({requestId:uuid,amountCents:award,spentOn:date,category:text(120),description:text(2000),documentId:uuid.optional()}).strict();
const spendingReverseSchema=z.object({requestId:uuid,reason}).strict();
const outcomeSchema=z.object({requestId:uuid,name:text(200),measure:text(1000),unitKind:z.enum(OUTCOME_UNITS),direction:z.enum(OUTCOME_DIRECTIONS),baseline:outcomeValue.nullable().optional(),target:outcomeValue,targetDate:date}).strict();
const outcomeReviseSchema=outcomeSchema.extend({expectedVersion:version,reason}).strict();
const outcomeReasonSchema=z.object({requestId:uuid,expectedVersion:version,reason}).strict();
const resultSchema=z.object({requestId:uuid,expectedVersion:version,periodStart:date,periodEnd:date,value:outcomeValue,method:text(1000),documentId:uuid}).strict();
const acceptSchema=z.object({requestId:uuid,expectedVersion:version}).strict();

const number=z.string().regex(/^\d{1,9}$/).transform(Number);
const limit=number.pipe(z.number().int().min(1).max(100)).optional();
const cursor=z.string().min(1).max(1000).optional();
const grantsQuery=z.object({stage:stage.optional(),funderPartyId:uuid.optional(),deadlineFrom:date.optional(),deadlineTo:date.optional(),limit,cursor}).strict();
const milestonesQuery=z.object({from:date.optional(),to:date.optional(),status:z.enum(['open','completed']).optional(),kind:kind.optional(),ownerIdentityId:uuid.optional(),grantId:uuid.optional(),limit,cursor}).strict();
const asOfQuery=z.object({asOf:date.optional()}).strict();
const noQuery=z.object({}).strict();

const parse=(schema,value,label='Request body')=>{
  const result=schema.safeParse(value);
  if(!result.success)persistenceFail(PERSISTENCE_CODES.INVALID,`${label} is invalid.`);
  return result.data;
};
const definedOnly=object=>Object.fromEntries(Object.entries(object).filter(([,value])=>value!==undefined));
// The actor always comes from the session; it is spread last so no body or query value can override it.
const context=req=>({tenantId:req.productionSession.tenantId,actorRole:req.productionSession.membership.role,actorIdentityId:req.productionSession.identityId});
const query=(schema,req)=>definedOnly(parse(schema,req.query,'Query'));
const id=(value,label)=>parse(uuid,value,label);

const requireFunctions=(deps,names,label)=>{for(const name of names)if(typeof deps[name]!=='function')throw new TypeError(`${label} require ${name}.`);};

export function installGrantsRoutes(app,{grantsService,requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule}={}){
  if(!app||typeof app.use!=='function')throw new TypeError('Grants routes require an Express app.');
  if(!grantsService||typeof grantsService!=='object')throw new TypeError('Grants routes require grantsService.');
  requireFunctions({requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule},['requireTenantSession','requireCsrf','requireRecentAuthentication','requireModule'],'Grants routes');
  const roleGate=(roles,label)=>roleCheck((req,res,next)=>{
    if(!roles.includes(req.productionSession?.membership?.role))return persistenceFail(PERSISTENCE_CODES.ISOLATION,`An authorized grants ${label} role is required.`);
    next();
  });
  const read=[requireTenantSession,requireModule('grants','read'),roleGate(READ_ROLES,'read')];
  const write=(roles=WRITE_ROLES)=>[requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule('grants','write'),roleGate(roles,'write')];
  const staff=write(WRITE_ROLES),admin=write(ADMIN_ROLES),service=grantsService,router=express.Router();

  // Static paths come before /:grantId so they are never captured as a grant id.
  router.get('/',...read,async(req,res)=>res.json(await service.listGrants({...query(grantsQuery,req),...context(req)})));
  router.post('/',...staff,async(req,res)=>res.status(201).json({grant:await service.createGrant({...parse(createGrantSchema,req.body),...context(req)})}));
  router.get('/summary',...read,async(req,res)=>res.json(await service.getSummary({...query(asOfQuery,req),...context(req)})));

  router.get('/milestones',...read,async(req,res)=>res.json(await service.listMilestones({...query(milestonesQuery,req),...context(req)})));
  router.get('/milestones/:milestoneId',...read,async(req,res)=>{parse(noQuery,req.query,'Query');res.json(await service.getMilestone({milestoneId:id(req.params.milestoneId,'Milestone ID'),...context(req)}));});
  router.patch('/milestones/:milestoneId',...staff,async(req,res)=>res.json({milestone:await service.updateMilestone({...parse(milestoneUpdateSchema,req.body),milestoneId:id(req.params.milestoneId,'Milestone ID'),...context(req)})}));
  router.post('/milestones/:milestoneId/complete',...staff,async(req,res)=>res.json({milestone:await service.completeMilestone({...parse(milestoneCompleteSchema,req.body),milestoneId:id(req.params.milestoneId,'Milestone ID'),...context(req)})}));
  router.post('/milestones/:milestoneId/reopen',...staff,async(req,res)=>res.json({milestone:await service.reopenMilestone({...parse(reasonSchema,req.body),milestoneId:id(req.params.milestoneId,'Milestone ID'),...context(req)})}));

  router.post('/documents/:documentId/archive',...admin,async(req,res)=>res.json({document:await service.archiveDocument({...parse(archiveSchema,req.body),documentId:id(req.params.documentId,'Document ID'),...context(req)})}));
  router.post('/gift-links/:linkId/unlink',...staff,async(req,res)=>res.json({giftLink:await service.unlinkGift({...parse(reasonSchema,req.body),linkId:id(req.params.linkId,'Gift link ID'),...context(req)})}));

  router.post('/expenditures/:expenditureId/reverse',...admin,async(req,res)=>res.status(201).json({expenditure:await service.reverseExpenditure({...parse(spendingReverseSchema,req.body),expenditureId:id(req.params.expenditureId,'Expenditure ID'),...context(req)})}));

  router.get('/:grantId',...read,async(req,res)=>{parse(noQuery,req.query,'Query');res.json(await service.getGrant({grantId:id(req.params.grantId,'Grant ID'),...context(req)}));});
  router.patch('/:grantId',...staff,async(req,res)=>res.json({grant:await service.updateGrant({...parse(updateGrantSchema,req.body),grantId:id(req.params.grantId,'Grant ID'),...context(req)})}));
  router.post('/:grantId/stage',...staff,async(req,res)=>res.json({grant:await service.changeStage({...parse(stageSchema,req.body),grantId:id(req.params.grantId,'Grant ID'),...context(req)})}));
  router.post('/:grantId/reopen',...admin,async(req,res)=>res.json({grant:await service.reopenGrant({...parse(reopenSchema,req.body),grantId:id(req.params.grantId,'Grant ID'),...context(req)})}));
  router.post('/:grantId/award',...staff,async(req,res)=>res.json({grant:await service.amendAward({...parse(awardSchema,req.body),grantId:id(req.params.grantId,'Grant ID'),...context(req)})}));
  // Admin-visibility evidence needs owner or admin; the service enforces that after the generic write gate.
  router.post('/:grantId/documents',...staff,async(req,res)=>res.status(201).json({document:await service.addDocument({...parse(documentSchema,req.body),grantId:id(req.params.grantId,'Grant ID'),...context(req)})}));
  router.post('/:grantId/milestones',...staff,async(req,res)=>res.status(201).json({milestone:await service.createMilestone({...parse(milestoneCreateSchema,req.body),grantId:id(req.params.grantId,'Grant ID'),...context(req)})}));
  router.post('/:grantId/expenditures',...staff,async(req,res)=>res.status(201).json({expenditure:await service.recordExpenditure({...parse(expenditureSchema,req.body),grantId:id(req.params.grantId,'Grant ID'),...context(req)})}));
  // Each answers with the outcome as it now stands, its results included. The repository decides who may withdraw a result.
  const outcomeId=req=>({outcomeId:id(req.params.outcomeId,'Outcome ID')}),resultId=req=>({resultId:id(req.params.resultId,'Result ID')});
  const change=(path,roles,name,schema,ids,status=200)=>router.post(`/:grantId/${path}`,...roles,async(req,res)=>
    res.status(status).json({outcome:await service[name]({...parse(schema,req.body),...ids(req),grantId:id(req.params.grantId,'Grant ID'),...context(req)})}));
  change('outcomes',staff,'createOutcome',outcomeSchema,()=>({}),201);
  change('outcomes/:outcomeId/revise',staff,'reviseOutcome',outcomeReviseSchema,outcomeId);
  change('outcomes/:outcomeId/retire',admin,'retireOutcome',outcomeReasonSchema,outcomeId);
  change('outcomes/:outcomeId/results',staff,'submitResult',resultSchema,outcomeId,201);
  change('results/:resultId/accept',admin,'acceptResult',acceptSchema,resultId);
  change('results/:resultId/reject',admin,'rejectResult',outcomeReasonSchema,resultId);
  change('results/:resultId/withdraw',staff,'withdrawResult',outcomeReasonSchema,resultId);
  router.post('/:grantId/gift-links',...staff,async(req,res)=>res.status(201).json({giftLink:await service.linkGift({...parse(giftLinkSchema,req.body),grantId:id(req.params.grantId,'Grant ID'),...context(req)})}));
  router.get('/:grantId/reconciliation',...read,async(req,res)=>res.json(await service.getReconciliation({...query(asOfQuery,req),grantId:id(req.params.grantId,'Grant ID'),...context(req)})));

  app.use('/api/grants',router);
  return router;
}
