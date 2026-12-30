import {pipelineSettingsSchema} from './salesPipelineSettings.js';
import {hasManagerGrant} from './crmManagerGrants.js';
import {DEFAULT_PEOPLE_MAPPING,normalizePeopleMapping,normalizeEntityMapping} from '../../shared/peopleCsvMapping.js';
import {z} from 'zod';
import {MIMEType,TextDecoder} from 'node:util';
import {createCrmAuditService} from './crmAuditService.js';
import {createCrmSettingsService} from './crmSettingsService.js';
import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {roleCheck} from './recentSignIn.js';

const uuid=z.string().uuid();
const partySchema=z.object({
  partyId:uuid.optional(),displayName:z.string().trim().min(1).max(200),status:z.enum(['active','inactive']).optional()
});
const partyUpdateSchema=z.object({
  displayName:z.string().trim().min(1).max(200).optional(),status:z.enum(['active','inactive']).optional(),
  expectedVersion:z.number().int().min(1)
});
const personSchema=partySchema.extend({
  firstName:z.string().trim().min(1).max(120),middleName:z.string().trim().min(1).max(120).optional().nullable(),
  lastName:z.string().trim().min(1).max(160),preferredName:z.string().trim().min(1).max(160).optional().nullable(),
  birthDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),isDeceased:z.boolean().optional()
});
const organizationSchema=partySchema.extend({
  legalName:z.string().trim().min(1).max(240),domain:z.string().trim().min(1).max(253).optional().nullable(),
  industry:z.string().trim().min(1).max(120).optional().nullable(),employeeCount:z.number().int().min(0).max(2147483647).optional().nullable(),
  foundedOn:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable()
});
const contactSchema=z.object({
  contactId:uuid.optional(),type:z.enum(['email','phone','address','website']),
  value:z.string().trim().min(1).max(500),displayValue:z.string().trim().min(1).max(500).optional(),
  // Verification is a server fact: a client that sends verifiedAt is refused.
  isPrimary:z.boolean().optional(),verifiedAt:z.never().optional()
});
const relationshipSchema=z.object({
  relationshipId:uuid.optional(),fromPartyId:uuid,toPartyId:uuid,type:z.enum(['employee','owner','member','parent','partner','other']),
  status:z.enum(['active','ended']).optional(),effectiveFrom:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  effectiveTo:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable()
}).strict();
const relationshipUpdateSchema=z.object({expectedVersion:z.number().int().min(1),status:z.enum(['active','ended']),effectiveTo:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),reason:z.string().trim().min(10).max(1000)}).strict();
const salesText=max=>z.string().trim().min(1).max(max).refine(value=>!value.includes('\0'));
const correction={expectedVersion:z.number().int().min(1),reason:salesText(1000).refine(value=>value.length>=10)};
const optionalDetail=max=>salesText(max).nullable().optional();
const detailsSchema=z.object({...correction,displayName:salesText(200).optional(),changes:z.object({
  firstName:salesText(120).optional(),middleName:optionalDetail(120),lastName:salesText(160).optional(),preferredName:optionalDetail(160),
  birthDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),deceased:z.boolean().optional(),
  legalName:salesText(240).optional(),domain:optionalDetail(253),industry:optionalDetail(120)}).strict()}).strict();
const contactCorrectionSchema=z.object({...correction,action:z.enum(['correct','make_primary','retire','restore']),value:salesText(500).optional()}).strict()
  .refine(body=>(body.action==='correct')===(body.value!==undefined));
const salesDate=z.iso.date().refine(value=>!value.startsWith('0000'));
const currencyScale=z.union([z.literal(0),z.literal(3)]).optional();
const salesCurrency=z.string().trim().regex(/^[A-Za-z]{3}$/);
const stageSchema=z.object({
  stageId:uuid,name:salesText(160),kind:z.enum(['open','won','lost']),
  position:z.number().int().min(1).max(100),probability:z.number().int().min(0).max(100)
}).strict();
const defaultPipelineSchema=z.object({
  pipelineId:uuid.optional(),name:salesText(200),stages:z.array(stageSchema).min(3).max(100)
}).strict();
const namedPipelineSchema=defaultPipelineSchema.extend({pipelineId:uuid});
const leadSchema=z.object({
  currencyScale,
  leadId:uuid.optional(),partyId:uuid,pipelineId:uuid,stageId:uuid,source:salesText(120),
  expectedPipelineVersion:z.number().int().positive().optional(),
  expectedValueCents:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),currency:salesCurrency,
  probability:z.number().int().min(0).max(100),expectedCloseDate:salesDate,
  ownerIdentityId:uuid.optional().nullable()
}).strict();
const leadStatusSchema=z.object({
  currencyScale,
  status:z.enum(['working','qualified','disqualified']),
  expectedVersion:z.number().int().positive(),expectedOwnerVersion:z.number().int().positive()
}).strict();
const convertLeadSchema=z.object({
  currencyScale,
  opportunityId:uuid.optional(),expectedVersion:z.number().int().min(1),expectedOwnerVersion:z.number().int().min(1).optional(),
  name:salesText(200),amountCents:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  currency:salesCurrency.optional(),probability:z.number().int().min(0).max(100),
  expectedCloseDate:salesDate
}).strict();
const opportunityStageSchema=z.object({
  currencyScale,
  stageId:uuid,expectedVersion:z.number().int().min(1),expectedPipelineVersion:z.number().int().min(1).optional(),expectedOwnerVersion:z.number().int().min(1).optional()
}).strict();
const activitySchema=z.object({
  activityId:uuid.optional(),activityType:z.enum(['call','meeting','email','message','other']),summary:z.string().trim().min(1).max(500),
  outcome:z.string().trim().min(1).max(2000).optional().nullable(),occurredAt:z.string().datetime().optional()
});
const taskSchema=z.object({
  taskId:uuid.optional(),title:z.string().trim().min(1).max(300),details:z.string().trim().min(1).max(4000).optional().nullable(),
  ownerIdentityId:uuid,dueAt:z.string().datetime().optional().nullable(),reminderAt:z.string().datetime().optional().nullable()
});
const taskUpdateSchema=z.object({
  expectedVersion:z.number().int().min(1),title:z.string().trim().min(1).max(300).optional(),details:z.string().trim().min(1).max(4000).optional().nullable(),
  status:z.enum(['open','in_progress','completed','cancelled']).optional(),ownerIdentityId:uuid.optional(),dueAt:z.string().datetime().optional().nullable(),reminderAt:z.string().datetime().optional().nullable()
});
const noteSchema=z.object({noteId:uuid.optional(),title:z.string().trim().min(1).max(300),body:z.string().trim().min(1).max(10000)});
const noteRevisionSchema=z.object({expectedVersion:z.number().int().min(1),body:z.string().trim().min(1).max(10000)});
const savedReportPageSchema=z.object({limit:z.string().regex(/^(?:[1-9][0-9]?|100)$/).optional(),before:uuid.optional()}).strict();
const importHistorySchema=z.object({before:uuid.optional()}).strict();
const reversalReviewSchema=z.object({}).strict();
const reversalApplySchema=z.object({reviewedToken:z.string().min(1).max(3000),reason:z.string().trim().min(10).max(300)}).strict();
const importKeySchema=z.string().trim().min(1).max(200).refine(value=>!value.includes(','));
const entitySchema=z.enum(['people','organizations','contacts','relationships']);
const importReconciliationSchema=z.object({reviewedToken:z.string().min(1).max(3000),reason:z.string().trim().min(10).max(500)}).strict();
const attachmentSchema=z.object({linkId:uuid.optional(),objectId:z.string().trim().min(1).max(500),objectRevision:z.number().int().min(1),fileName:z.string().trim().min(1).max(255)});
const ownerSchema=z.object({newOwnerIdentityId:uuid.nullable(),expectedVersion:z.number().int().min(1)});
const reportRequestSchema=z.object({definition:z.unknown()}).strict();
const reportSaveSchema=z.object({reportId:uuid.optional(),name:z.string().trim().min(1).max(200),definition:z.unknown()}).strict();
const reportUpdateSchema=z.object({expectedVersion:z.number().int().min(1),name:z.string().trim().min(1).max(200),definition:z.unknown()}).strict();

const parse=(schema,value)=>{
  const result=schema.safeParse(value);
  if(!result.success)persistenceFail(PERSISTENCE_CODES.INVALID,'Request body is invalid.');
  return result.data;
};
const parseQuery=(req)=>{
  const type=req.query.type;
  const limit=Number(req.query.limit??50),offset=Number(req.query.offset??0);
  if(type!==undefined&&!['person','organization'].includes(type))persistenceFail(PERSISTENCE_CODES.INVALID,'Party type is invalid.');
  if(!Number.isSafeInteger(limit)||limit<1||limit>100)persistenceFail(PERSISTENCE_CODES.INVALID,'Limit must be between 1 and 100.');
  if(!Number.isSafeInteger(offset)||offset<0)persistenceFail(PERSISTENCE_CODES.INVALID,'Offset must be zero or a positive integer.');
  return {type:type??null,search:typeof req.query.search==='string'?req.query.search.trim()||null:null,limit,offset};
};
// Pickers leave merged records out on the server, so they cannot use up the limit.
const parseExcludeMerged=(req)=>{
  const value=req.query.excludeMerged;
  if(value===undefined)return {};
  if(!['true','false'].includes(value))persistenceFail(PERSISTENCE_CODES.INVALID,'Exclude merged must be true or false.');
  return {excludeMerged:value==='true'};
};
const relationshipFilterSchema=z.object({partyId:uuid.optional(),direction:z.enum(['both','from','to']).optional()});
const parseSalesQuery=(req,allowedStatuses)=>{
  const status=req.query.status;
  const limit=Number(req.query.limit??50),offset=Number(req.query.offset??0);
  if(status!==undefined&&!allowedStatuses.includes(status))persistenceFail(PERSISTENCE_CODES.INVALID,'Status is invalid.');
  if(!Number.isSafeInteger(limit)||limit<1||limit>100)persistenceFail(PERSISTENCE_CODES.INVALID,'Limit must be between 1 and 100.');
  if(!Number.isSafeInteger(offset)||offset<0)persistenceFail(PERSISTENCE_CODES.INVALID,'Offset must be zero or a positive integer.');
  const query={status:status??null,limit,offset};
  if(allowedStatuses.length&&req.query.pipelineId!==undefined)query.pipelineId=parse(uuid,req.query.pipelineId);
  return query;
};

export function installCrmRoutes(app,{crmService,crmReportingService=null,crmImportService=null,tenantPool=null,auditCursorSecret=null,requireTenantSession,requireCsrf,requireRecentAuthentication}={}){
  if(!app||typeof app.get!=='function')throw new TypeError('CRM routes require an Express app.');
  if(!crmService||typeof crmService!=='object')throw new TypeError('CRM routes require crmService.');
  for(const [name,value] of [['requireTenantSession',requireTenantSession],['requireCsrf',requireCsrf],['requireRecentAuthentication',requireRecentAuthentication]])if(typeof value!=='function')throw new TypeError(`CRM routes require ${name}.`);
  const readRole=roleCheck((req,res,next)=>{
    const role=req.productionSession?.membership?.role;
    if(!['owner','admin','staff','viewer'].includes(role))return persistenceFail(PERSISTENCE_CODES.ISOLATION,'An authorized CRM read role is required.');
    next();
  });
  const writeRole=roleCheck((req,res,next)=>{
    const role=req.productionSession?.membership?.role;
    if(!['owner','admin','staff'].includes(role))return persistenceFail(PERSISTENCE_CODES.ISOLATION,'An authorized CRM write role is required.');
    next();
  });
  const exportRole=roleCheck((req,res,next)=>{
    if(!['owner','admin'].includes(req.productionSession?.membership?.role)&&
       !hasManagerGrant(req.productionSession,'export',req.body?.definition?.dataset)){
      return persistenceFail(PERSISTENCE_CODES.ISOLATION,'An authorized CRM export role is required.');
    }
    next();
  });
  const importRole=roleCheck((req,res,next)=>{
    if(!['owner','admin'].includes(req.productionSession?.membership?.role))return persistenceFail(PERSISTENCE_CODES.ISOLATION,'An authorized CRM import role is required.');
    next();
  });
  const write=[requireTenantSession,requireCsrf,requireRecentAuthentication,writeRole];
  const pipelineAdmin=roleCheck((req,res,next)=>{
    if(!['owner','admin'].includes(req.productionSession?.membership?.role))persistenceFail(PERSISTENCE_CODES.ISOLATION,'Pipeline administration is unavailable.');
    next();
  });
  const exporter=[requireTenantSession,requireCsrf,requireRecentAuthentication,exportRole];
  const importer=[requireTenantSession,requireCsrf,requireRecentAuthentication,importRole];
  const read=[requireTenantSession,readRole];
  if(tenantPool){
    const settings=createCrmSettingsService({tenantPool});
    const preferences=(req,res,next)=>{
      res.set('Cache-Control','private, no-store');
      if(Object.keys(req.query).length)persistenceFail(PERSISTENCE_CODES.INVALID,'Workspace settings do not accept query parameters.');
      next();
    };
    app.get('/api/crm/settings',...read,preferences,async(req,res)=>{
      res.json({settings:await settings.read(req.productionSession)});
    });
    app.put('/api/crm/settings',requireTenantSession,requireCsrf,requireRecentAuthentication,preferences,async(req,res)=>{
      res.json({settings:await settings.update(req.productionSession,req.body)});
    });
  }
  if(tenantPool&&auditCursorSecret){
    const audit=createCrmAuditService({tenantPool,auditCursorSecret});
    app.get('/api/crm/audit',requireTenantSession,requireRecentAuthentication,async(req,res)=>{
      res.set('Cache-Control','private, no-store');
      res.json(await audit.list(req.productionSession,req.query));
    });
    app.get('/api/crm/audit/platform',requireTenantSession,requireRecentAuthentication,async(req,res)=>{
      res.set('Cache-Control','private, no-store');
      res.json(await audit.listPlatformActions(req.productionSession));
    });
  }
  const context=req=>({tenantId:req.productionSession.tenantId,actorRole:req.productionSession.membership.role,actorIdentityId:req.productionSession.identityId,auditSession:req.productionSession});

  app.get('/api/crm/parties',...read,async(req,res)=>res.json({parties:await crmService.listParties({...parseQuery(req),...parseExcludeMerged(req),...context(req)})}));
  app.get('/api/crm/parties/:partyId',...read,async(req,res)=>res.json({party:await crmService.getParty({partyId:req.params.partyId,...context(req)})}));
  app.post('/api/crm/people',...write,async(req,res)=>res.status(201).json({party:await crmService.createPerson({...parse(personSchema,req.body),...context(req)})}));
  app.post('/api/crm/organizations',...write,async(req,res)=>res.status(201).json({party:await crmService.createOrganization({...parse(organizationSchema,req.body),...context(req)})}));
  app.patch('/api/crm/parties/:partyId',...write,async(req,res)=>res.json({party:await crmService.updateParty({...parse(partyUpdateSchema,req.body),partyId:req.params.partyId,...context(req)})}));
  app.get('/api/crm/parties/:partyId/contacts',...read,async(req,res)=>res.json({contacts:await crmService.listContacts({...parseQuery(req),partyId:req.params.partyId,...context(req)})}));
  app.post('/api/crm/parties/:partyId/contacts',...write,async(req,res)=>res.status(201).json({contact:await crmService.createContact({...parse(contactSchema,req.body),partyId:req.params.partyId,...context(req)})}));
  app.get('/api/crm/relationships',...read,async(req,res)=>{
    const {partyId=null,direction='both'}=parse(relationshipFilterSchema,req.query);
    res.json({relationships:await crmService.listRelationships({...parseQuery(req),partyId,direction,...context(req)})});
  });
  app.post('/api/crm/relationships',...write,async(req,res)=>res.status(201).json({relationship:await crmService.createRelationship({...parse(relationshipSchema,req.body),...context(req)})}));
  app.patch('/api/crm/parties/:partyId/details',...write,async(req,res)=>res.json({party:await crmService.updateDetails({...parse(detailsSchema,req.body),partyId:parse(uuid,req.params.partyId),...context(req)})}));
  app.patch('/api/crm/contacts/:contactId',...write,async(req,res)=>res.json(await crmService.updateContact({...parse(contactCorrectionSchema,req.body),contactId:parse(uuid,req.params.contactId),...context(req)})));
  app.patch('/api/crm/relationships/:relationshipId',...write,async(req,res)=>res.json({relationship:await crmService.updateRelationship({...parse(relationshipUpdateSchema,req.body),relationshipId:parse(uuid,req.params.relationshipId),...context(req)})}));
  app.get('/api/crm/pipelines',...read,async(req,res)=>res.json({pipelines:await crmService.listPipelines({...parseSalesQuery(req,[]),...context(req)})}));
  app.patch('/api/crm/pipelines/default',...write,async(req,res)=>{
    const pipeline=await crmService.updatePipelineSettings({...parse(pipelineSettingsSchema,req.body),...context(req)});
    res.json({pipeline});
  });
  app.patch('/api/crm/pipelines/:pipelineId',...write,pipelineAdmin,async(req,res)=>{
    const settings=parse(pipelineSettingsSchema,req.body);
    if(settings.pipelineId!==parse(uuid,req.params.pipelineId).toLowerCase())persistenceFail(PERSISTENCE_CODES.INVALID,'Pipeline ID does not match.');
    const pipeline=await crmService.updatePipelineSettings({...settings,...context(req),namedPipeline:true});
    res.json({pipeline});
  });
  app.post('/api/crm/pipelines',...write,pipelineAdmin,async(req,res)=>{
    const pipeline=await crmService.createPipeline({...parse(namedPipelineSchema,req.body),...context(req)});
    res.status(pipeline.created===false?200:201).json({pipeline});
  });
  app.post('/api/crm/pipelines/default',...write,async(req,res)=>{
    const pipeline=await crmService.ensureDefaultPipeline({...parse(defaultPipelineSchema,req.body),...context(req)});
    res.status(pipeline?.created===false?200:201).json({pipeline});
  });
  app.get('/api/crm/leads',...read,async(req,res)=>res.json({leads:await crmService.listLeads({...parseSalesQuery(req,['new','working','qualified','converted','disqualified']),...context(req)})}));
  app.post('/api/crm/leads',...write,async(req,res)=>{
    const lead=await crmService.createLead({...parse(leadSchema,req.body),...context(req)});
    res.status(lead.created===false?200:201).json({lead});
  });
  app.post('/api/crm/leads/:leadId/status',...write,async(req,res)=>{
    const lead=await crmService.changeLeadStatus({...parse(leadStatusSchema,req.body),leadId:parse(uuid,req.params.leadId),...context(req)});
    res.json({lead});
  });
  app.post('/api/crm/leads/:leadId/convert',...write,async(req,res)=>{
    const result=await crmService.convertLead({...parse(convertLeadSchema,req.body),leadId:parse(uuid,req.params.leadId),...context(req)});
    res.status(result.created===false?200:201).json(result);
  });
  const historyQuery=z.object({
    expectedVersion:z.string().regex(/^[1-9]\d{0,9}$/).transform(Number),
    offset:z.string().regex(/^(0|[1-9]\d{0,9})$/).transform(Number).optional()
  }).strict();
  app.get('/api/crm/opportunities/:opportunityId/history',...read,async(req,res)=>{
    const input={...parse(historyQuery,req.query),opportunityId:parse(uuid,req.params.opportunityId),...context(req)};
    res.set('Cache-Control','no-store').json(await crmService.listOpportunityHistory(input));
  });
  app.get('/api/crm/opportunities',...read,async(req,res)=>res.json({opportunities:await crmService.listOpportunities({...parseSalesQuery(req,['open','won','lost']),...context(req)})}));
  app.post('/api/crm/opportunities/:opportunityId/stage',...write,async(req,res)=>res.json({opportunity:await crmService.changeOpportunityStage({...parse(opportunityStageSchema,req.body),opportunityId:parse(uuid,req.params.opportunityId),...context(req)})}));
  app.get('/api/crm/members',...read,async(req,res)=>res.json({members:await crmService.listAssignmentMembers(context(req))}));
  app.get('/api/crm/subjects/:subjectId',...read,async(req,res)=>res.json({subject:await crmService.getSubject({subjectId:req.params.subjectId,...context(req)})}));
  app.post('/api/crm/subjects/:subjectId/activities',...write,async(req,res)=>res.status(201).json({activity:await crmService.createActivity({...parse(activitySchema,req.body),subjectId:req.params.subjectId,...context(req)})}));
  app.get('/api/crm/subjects/:subjectId/tasks',...read,async(req,res)=>{const {limit}=parseQuery(req);res.json(await crmService.listSubjectTasks({subjectId:req.params.subjectId,limit,cursor:typeof req.query.cursor==='string'?req.query.cursor:null,...context(req)}));});
  app.get('/api/crm/tasks/:taskId',...read,async(req,res)=>res.json({task:await crmService.getTask({taskId:req.params.taskId,...context(req)})}));
  app.post('/api/crm/subjects/:subjectId/tasks',...write,async(req,res)=>res.status(201).json({task:await crmService.createTask({...parse(taskSchema,req.body),subjectId:req.params.subjectId,...context(req)})}));
  app.patch('/api/crm/tasks/:taskId',...write,async(req,res)=>res.json({task:await crmService.updateTask({...parse(taskUpdateSchema,req.body),taskId:req.params.taskId,...context(req)})}));
  app.get('/api/crm/subjects/:subjectId/notes',...read,async(req,res)=>{const {limit}=parseQuery(req);res.json(await crmService.listSubjectNotes({subjectId:req.params.subjectId,limit,cursor:typeof req.query.cursor==='string'?req.query.cursor:null,...context(req)}));});
  app.post('/api/crm/subjects/:subjectId/notes',...write,async(req,res)=>res.status(201).json({note:await crmService.createNote({...parse(noteSchema,req.body),subjectId:req.params.subjectId,...context(req)})}));
  app.get('/api/crm/notes/:noteId',...read,async(req,res)=>res.json({note:await crmService.getNote({noteId:req.params.noteId,...context(req)})}));
  app.post('/api/crm/notes/:noteId/revisions',...write,async(req,res)=>res.status(201).json({note:await crmService.reviseNote({...parse(noteRevisionSchema,req.body),noteId:req.params.noteId,...context(req)})}));
  app.post('/api/crm/subjects/:subjectId/attachments',...write,async(req,res)=>res.status(201).json({attachment:await crmService.linkAttachment({...parse(attachmentSchema,req.body),subjectId:req.params.subjectId,...context(req)})}));
  app.patch('/api/crm/subjects/:subjectId/owner',...write,async(req,res)=>res.json({subject:await crmService.changeSubjectOwner({...parse(ownerSchema,req.body),subjectId:req.params.subjectId,...context(req)})}));
  app.get('/api/crm/subjects/:subjectId/timeline',...read,async(req,res)=>{
    const limit=Number(req.query.limit??50);if(!Number.isSafeInteger(limit)||limit<1||limit>100)persistenceFail(PERSISTENCE_CODES.INVALID,'Limit must be between 1 and 100.');
    res.json(await crmService.listTimeline({subjectId:req.params.subjectId,limit,cursor:typeof req.query.cursor==='string'?req.query.cursor:null,...context(req)}));
  });
  if(crmReportingService){
   app.get('/api/crm/dashboard',...read,async(req,res)=>{
    const dataset=typeof req.query.dataset==='string'?req.query.dataset:'opportunities',from=req.query.from,to=req.query.to;
    if(typeof from!=='string'||typeof to!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(from)||!/^\d{4}-\d{2}-\d{2}$/.test(to))persistenceFail(PERSISTENCE_CODES.INVALID,'Dashboard date range is invalid.');
    res.json({dashboard:await crmReportingService.dashboard({dataset,from,to,...context(req)})});
   });
   app.get('/api/crm/reports',...read,async(req,res)=>{
    const {before,limit}=parse(savedReportPageSchema,req.query);
    res.set('Cache-Control','private, no-store');
    res.json(await crmReportingService.listReports({limit:limit===undefined?undefined:Number(limit),...(before?{before}:{}),...context(req)}));
   });
   // The home page asks for this on every visit, so it is a fixed read and not a report run, which counts against the bulk allowance.
   app.get('/api/crm/due-tasks',...read,async(req,res)=>{
    const through=req.query.through;
    if(typeof through!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(through))persistenceFail(PERSISTENCE_CODES.INVALID,'Due date is invalid.');
    res.json(await crmReportingService.dueTasks({through,...context(req)}));
   });
   app.post('/api/crm/reports/execute',requireTenantSession,requireCsrf,readRole,async(req,res)=>res.json(await crmReportingService.executeReport({...parse(reportRequestSchema,req.body),...context(req)})));
   app.post('/api/crm/reports',...write,async(req,res)=>res.status(201).json({report:await crmReportingService.saveReport({...parse(reportSaveSchema,req.body),...context(req)})}));
   app.patch('/api/crm/reports/:reportId',...write,async(req,res)=>res.json({report:await crmReportingService.updateReport({...parse(reportUpdateSchema,req.body),reportId:req.params.reportId,...context(req)})}));
   app.post('/api/crm/exports',...exporter,async(req,res)=>{const result=await crmReportingService.exportReport({...parse(reportRequestSchema,req.body),...context(req)});res.setHeader('Content-Type','text/csv; charset=utf-8');res.setHeader('Content-Disposition',`attachment; filename="${result.filename.replace(/[^A-Za-z0-9._-]/g,'_')}"`);res.setHeader('X-Content-Type-Options','nosniff');res.send(result.csv);});
  }
  if(crmImportService){
   if(typeof crmImportService.listImportHistory==='function'){
    app.get('/api/crm/imports/history',requireTenantSession,requireRecentAuthentication,importRole,async(req,res)=>{
     res.set('Cache-Control','private, no-store');
     const {before}=parse(importHistorySchema,req.query);
     res.json(await crmImportService.listImportHistory({...context(req),before}));
    });
   }
   const importSource=req=>{
    const sourceSystem=req.get('X-Source-System');
    if(!sourceSystem||!req.is('text/csv'))persistenceFail(PERSISTENCE_CODES.INVALID,'Import source or CSV body is invalid.');
    let csv;
    try{
     const charset=new MIMEType(req.get('Content-Type')).params.get('charset');
     if(charset&&!['utf-8','utf8'].includes(charset.toLowerCase()))throw new Error('Unsupported charset.');
     // The raw production parser enforces 4 MiB. Fatal UTF-8 decoding rejects invalid
     // bytes; ignoreBOM preserves a leading BOM as part of the submitted source hash.
     csv=Buffer.isBuffer(req.body)?new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(req.body):req.body;
    }catch{persistenceFail(PERSISTENCE_CODES.INVALID,'Import CSV encoding is invalid.');}
    if(typeof csv!=='string')persistenceFail(PERSISTENCE_CODES.INVALID,'Import CSV body is invalid.');
    const query=req.query;
    if(Object.keys(query).some(key=>key!=='mapping'))persistenceFail(PERSISTENCE_CODES.INVALID,'Import query is invalid.');
    const encoded=req.get('X-Column-Mapping');
    if(encoded!==undefined){
     const entityType=parse(entitySchema,req.get('X-Entity-Type')??'people');
     try{
      if(query.mapping!==undefined||!encoded||encoded.length>5462)throw new Error();
      const bytes=Buffer.from(encoded,'base64url');
      if(bytes.length>4096||bytes.toString('base64url')!==encoded)throw new Error();
      const decoded=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
      return {sourceSystem,csv,mapping:normalizeEntityMapping(entityType,JSON.parse(decoded))};
     }catch{persistenceFail(PERSISTENCE_CODES.INVALID,'Import column mapping is invalid.');}
    }
    if(query.mapping===undefined)return {sourceSystem,csv};
    if(req.get('X-Entity-Type')!==undefined&&req.get('X-Entity-Type')!=='people')persistenceFail(PERSISTENCE_CODES.INVALID,'Use a column mapping header for this record type.');
    let mapping;
    try{
     if(typeof query.mapping!=='string'||Buffer.byteLength(query.mapping,'utf8')>4096)throw new Error();
     mapping=normalizePeopleMapping(JSON.parse(query.mapping));
    }catch{persistenceFail(PERSISTENCE_CODES.INVALID,'Import column mapping is invalid.');}
    return {sourceSystem,csv,mapping};
   };
   const importIdentity=req=>({idempotencyKey:parse(importKeySchema,req.get('Idempotency-Key')),...importSource(req)});
   const jsonAction=req=>{
    if(req.get('X-Column-Mapping')!==undefined||!req.is('application/json')||Object.keys(req.query).length)persistenceFail(PERSISTENCE_CODES.INVALID,'Invalid import request.');
    return req.body;
   };
   const runImport=async(method,legacy,req,input,{mappingReview=false}={})=>{
    const entityType=parse(entitySchema,req.get('X-Entity-Type')??'people');
    if(mappingReview&&!['people','organizations'].includes(entityType))persistenceFail(PERSISTENCE_CODES.INVALID,'Mapping review supports people and organizations only.');
    if(typeof crmImportService[method]==='function'){
     // Older clients treat unmapped columns as metadata. Only explicit typed
     // templates may interpret existing_party_id as a request to link a record.
     const defaults=input.csv!==undefined&&req.get('X-Entity-Type')===undefined?{mapping:DEFAULT_PEOPLE_MAPPING}:{};
     return crmImportService[method]({...defaults,...input,...context(req),entityType});
    }
    if(entityType!=='people')persistenceFail(PERSISTENCE_CODES.INVALID,'Import entity type is unavailable.');
    return crmImportService[legacy]({...input,...context(req)});
   };
   app.post('/api/crm/imports/preview',...importer,async(req,res)=>res.status(201).json({batch:await runImport('previewEntity','previewPeople',req,importIdentity(req))}));
   app.post('/api/crm/imports/mappings/review',...importer,async(req,res)=>res.json(await runImport('reviewEntityMappingConflicts','reviewPeopleMappingConflicts',req,importSource(req),{mappingReview:true})));
   app.post('/api/crm/imports/mappings/reconcile',...importer,async(req,res)=>res.json({mapping:await runImport('reconcileEntityMapping','reconcilePeopleMapping',req,parse(importReconciliationSchema,jsonAction(req)),{mappingReview:true})}));
   if(typeof crmImportService.reviewReversal==='function'&&typeof crmImportService.reverseImport==='function'){
    app.post('/api/crm/imports/:batchId/reversal/review',...importer,async(req,res)=>{
     const batchId=parse(uuid,req.params.batchId).toLowerCase();parse(reversalReviewSchema,jsonAction(req));
     res.json({review:await crmImportService.reviewReversal({batchId,...context(req)})});
    });
    app.post('/api/crm/imports/:batchId/reversal/apply',...importer,async(req,res)=>{
     const batchId=parse(uuid,req.params.batchId).toLowerCase(),input=parse(reversalApplySchema,jsonAction(req)),idempotencyKey=parse(importKeySchema,req.get('Idempotency-Key'));
     res.json({reversal:await crmImportService.reverseImport({...input,batchId,idempotencyKey,...context(req)})});
    });
   }
   app.post('/api/crm/imports/:batchId/commit',...importer,async(req,res)=>{
    const versionHeader=req.get('If-Match'),expectedVersion=Number(versionHeader),expectedSourceSha256=req.get('X-Source-SHA256');
    if(!/^[1-9][0-9]*$/.test(versionHeader??'')||!Number.isSafeInteger(expectedVersion))persistenceFail(PERSISTENCE_CODES.INVALID,'Import version is invalid.');
    if(!/^[a-f0-9]{64}$/.test(expectedSourceSha256??''))persistenceFail(PERSISTENCE_CODES.INVALID,'Import source digest is invalid.');
    res.json({batch:await runImport('commitEntity','commitPeople',req,{...importIdentity(req),batchId:parse(uuid,req.params.batchId).toLowerCase(),expectedVersion,expectedSourceSha256})});
   });
  }
  return crmService;
}
