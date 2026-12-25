import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {normalizePolicyInput} from '../server/production/fundraisingReceiptPolicy.js';
import {createFundraisingReceiptService,buildReceiptSnapshot} from '../server/production/fundraisingReceipts.js';
import {PERSISTENCE_CODES} from '../server/persistence/contract.js';

// Receipt policy (W03 slice 2): validation, owner-only approval and the screens. Real database behaviour, including which
// version is in force and the issue trigger, is proved in tests/integration/production-fundraising-receipts-postgres.test.js.
const root=new URL('../',import.meta.url);
function bundle(path){
  const result=buildSync({entryPoints:[fileURLToPath(new URL(path,root))],bundle:true,write:false,format:'cjs',platform:'node',external:['react'],loader:{'.css':'empty'},logLevel:'silent'});
  const module={exports:{}};
  new Function('require','module','exports',result.outputFiles[0].text)(()=>React,module,module.exports);
  return module.exports.default;
}
const html=(path,props)=>renderToStaticMarkup(React.createElement(bundle(path),props));

const valid={expectedVersion:0,jurisdictionCode:'US-CA',receiptWording:'Receipt words.',statementWording:'Statement words.',statementTitle:'Giving statement',
  includeReceiptedGifts:false,effectiveFrom:'2026-01-01',approvalReference:'REF-1',approved:true};

test('a policy needs every approved field, a real date and a country or region code',()=>{
  assert.equal(normalizePolicyInput(valid).jurisdictionCode,'US-CA');
  for(const [field,value] of [['approved',false],['expectedVersion',-1],['jurisdictionCode','usa'],['receiptWording',' '],['statementWording','x'.repeat(4001)],
    ['statementTitle','x'.repeat(121)],['includeReceiptedGifts','yes'],['effectiveFrom','2026-02-30'],['approvalReference','']])
    assert.throws(()=>normalizePolicyInput({...valid,[field]:value}),{code:PERSISTENCE_CODES.INVALID},field);
});

test('only an owner approves a policy; an admin is refused before any database work',async()=>{
  const calls=[];
  const tenantPool={withTenantSession:async()=>{calls.push('read');},withTransaction:async()=>{calls.push('write');}};
  const service=createFundraisingReceiptService({tenantPool,moduleService:{authorize:async()=>({allowed:true})}});
  for(const actorRole of ['admin','staff','viewer'])
    await assert.rejects(service.approveReceiptPolicy({...valid,tenantId:'11111111-1111-4111-8111-111111111111',actorRole,actorIdentityId:'22222222-2222-4222-8222-222222222222'}),{code:PERSISTENCE_CODES.ISOLATION});
  assert.deepEqual(calls,[]);
});

const stored={policyVersion:2,jurisdictionCode:'US-CA',receiptWording:'Receipt words.',statementWording:'Statement words.',statementTitle:'Giving statement',
  includeReceiptedGifts:true,effectiveFrom:'2026-01-01',approvalReference:'REF-2',approvedAt:'2026-01-01T00:00:00.000Z'};
const client={request:async()=>({})};

test('the policy screen gives an owner the form, shows an admin the history only, and says when nothing is in force',()=>{
  const component='src/production/ReceiptPolicySettings.jsx';
  const owner=html(component,{client,canApprove:true,seed:{policy:stored,history:[stored]}});
  for(const label of ['Jurisdiction code','Receipt wording','Statement wording','Statement title','Effective from','Approval reference','Approve receipt policy'])assert.ok(owner.includes(label),label);
  assert.match(owner,/Version 2/);
  const admin=html(component,{client,canApprove:false,seed:{policy:stored,history:[stored]}});
  assert.ok(!admin.includes('<form'));
  assert.match(admin,/Only an owner can approve a receipt policy/);
  const none=html(component,{client,canApprove:false,seed:{policy:null,history:[]}});
  assert.match(none,/No receipt policy is in force, so no receipt can be issued/);
});

test('a printed receipt shows its frozen policy wording, or says it predates policy records',()=>{
  const profile={profileVersion:1,organizationName:'Hope',address:'1 Main',taxIdentifier:'T',signatureLabel:'Treasurer',customFooter:'',approvedByIdentityId:'x',approvedAt:'2026-01-01T00:00:00.000Z'};
  const input={profile,party:{partyId:'p',displayName:'Ada',partyType:'person'},allocations:[{designationId:'44444444-4444-4444-8444-444444444444',amountCents:100}],
    gift:{giftId:'33333333-3333-4333-8333-333333333333',giftDate:'2026-01-02',amountCents:100,currency:'USD',giftType:'cash',paymentMethod:'check',externalRef:null},
    request:{giftId:'33333333-3333-4333-8333-333333333333',profileVersion:1,noncashDescription:null,benefitsDescription:null,benefitValueCents:null,benefitsAssessment:'None provided',revenueClassification:'Contribution'}};
  const receipt=(snapshot,status)=>({status,receiptNumber:'R-1',issueDate:'2026-01-03',profileVersion:1,snapshot,snapshotSha256:'a'.repeat(64),currency:'USD'});
  const policy={policyVersion:3,jurisdictionCode:'US-CA',receiptWording:'No goods were provided.',effectiveFrom:'2026-01-01',approvalReference:'REF-3'};
  const view='src/production/ReceiptPrintView.jsx';
  assert.match(html(view,{receipt:receipt(buildReceiptSnapshot({...input,policy}),'issued')}),/No goods were provided\./);
  assert.match(html(view,{receipt:receipt(buildReceiptSnapshot(input),'issued')}),/Issued before policy records/);
  assert.match(html(view,{receipt:receipt(buildReceiptSnapshot(input),'prepared')}),/Prepared without an approved receipt policy\. Prepare it again\./);
  const annual={kind:'annual',profile,recipient:{partyId:'p',displayName:'Ada'},calendarYear:2025,currency:'USD',giftCount:0,totalCents:0,gifts:[],policy:{wording:'Annual words.'}};
  assert.match(html('src/production/AnnualReceiptPrintView.jsx',{receipt:receipt(annual,'issued')}),/Annual words\./);
});

test('wording the PDF cannot draw is refused at approval, naming the field, so it can never block later files',()=>{
  for(const [field,label] of [['receiptWording','Receipt wording'],['statementWording','Statement wording'],['statementTitle','Statement title']])
    // The last is a right-to-left line too long to draw unwrapped; a title is capped far below that length.
    for(const value of ['Thank you 😀','Thank\u200byou','感謝','תודה','شكرا Riley',...(field==='statementTitle'?[]:['محمد '.repeat(60).trim()])])
      assert.throws(()=>normalizePolicyInput({...valid,[field]:value}),error=>{
        assert.equal(error.code,PERSISTENCE_CODES.INVALID,value);assert.match(error.message,new RegExp(`^${label} .*PDF`),value);return true;
      },`${field} ${value}`);
  const fine='Thank you, Zoë.\r\n\tΩμέγα и Киев\n\nشکرا\nرضا\u200cزاده';
  assert.equal(normalizePolicyInput({...valid,receiptWording:fine,statementWording:fine}).receiptWording,fine);
});
