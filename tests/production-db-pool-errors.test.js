import test from 'node:test';
import assert from 'node:assert/strict';
import {classifyError,PERSISTENCE_CODES} from '../server/persistence/index.js';

test('deadlock_detected and serialization_failure are retryable conflicts, not an unavailable database',()=>{
 for(const [code,message] of [['40P01','deadlock detected'],['40001','could not serialize access due to concurrent update']]){
  const failure=classifyError({code,message});
  assert.equal(failure.code,PERSISTENCE_CODES.CONFLICT,`${code} must be a conflict`);
  assert.equal(failure.detail.pgCode,code);
  assert.equal(failure.detail.transactionRetryable,true,`${code} rolled the whole transaction back; the caller may replay it`);
  // The pool-level retry flag is reserved for failures that prove no statement ran.
  assert.notEqual(failure.detail.retryable,true,`${code} must not be retried by the connection pool`);
 }
});

test('intelligence policy conflicts require a fresh decision',()=>{
 const error=classifyError({code:'23514',constraint:'intelligence_policy_conflict',message:'Changed'});
 assert.equal(error.code,PERSISTENCE_CODES.CONFLICT);
 assert.notEqual(error.detail.transactionRetryable,true);
});

test('payment version conflicts require deliberate review',()=>{
 const error=classifyError({code:'23514',constraint:'payment_intent_conflict',message:'State changed'});
 assert.equal(error.code,PERSISTENCE_CODES.CONFLICT);
 assert.notEqual(error.detail.transactionRetryable,true);
});

test('concurrent case or queue changes require a fresh read',()=>{
 const error=classifyError({code:'23514',constraint:'service_case_conflict',message:'Case changed'});
 assert.equal(error.code,PERSISTENCE_CODES.CONFLICT);
 assert.notEqual(error.detail.transactionRetryable,true);
});

test('conflicting or overlapping terms require a fresh read',()=>{
 const error=classifyError({code:'23514',constraint:'membership_term_conflict',message:'Term changed'});
 assert.equal(error.code,PERSISTENCE_CODES.CONFLICT);
 assert.notEqual(error.detail.transactionRetryable,true);
});

test('repeated campaign runs require a fresh review',()=>{
 const error=classifyError({code:'23514',constraint:'marketing_run_conflict',message:'Already simulated'});
 assert.equal(error.code,PERSISTENCE_CODES.CONFLICT);
 assert.notEqual(error.detail.transactionRetryable,true);
});

test('stale campaign recipients require a fresh review',()=>{
 const error=classifyError({code:'23514',constraint:'marketing_campaign_conflict',message:'Recipients changed'});
 assert.equal(error.code,PERSISTENCE_CODES.CONFLICT);
 assert.notEqual(error.detail.transactionRetryable,true);
});

test('stale audience and template versions require a fresh review',()=>{
 const error=classifyError({code:'23514',constraint:'marketing_definition_conflict',message:'Definition changed'});
 assert.equal(error.code,PERSISTENCE_CODES.CONFLICT);
 assert.notEqual(error.detail.transactionRetryable,true);
});

test('changed marketing decisions require current consent and contact versions',()=>{
 const error=classifyError({code:'23514',constraint:'marketing_consent_conflict',message:'Contact changed'});
 assert.equal(error.code,PERSISTENCE_CODES.CONFLICT);
 assert.equal(error.detail.pgCode,'23514');
 assert.notEqual(error.detail.transactionRetryable,true);
});

test('a volunteer scheduling conflict requires review before a retry',()=>{
 const error=classifyError({code:'23514',constraint:'volunteer_scheduling_conflict',message:'Shift changed'});
 assert.equal(error.code,PERSISTENCE_CODES.CONFLICT);
 assert.notEqual(error.detail.transactionRetryable,true);
});

test('award and sponsorship allocation conflicts retain SQLSTATE and require a fresh read',()=>{
 for(const constraint of ['grant_gift_pledge_exclusive','grant_gift_snapshot_current','event_sponsorship_gift_exclusive','event_sponsorship_ineligible']){
  const error=classifyError({code:'23514',constraint,message:'Changed allocation'});
  assert.equal(error.code,PERSISTENCE_CODES.CONFLICT);
  assert.equal(error.detail.pgCode,'23514');
  assert.equal(error.message,'Changed allocation');
  assert.notEqual(error.detail.retryable,true);
 }
 assert.equal(classifyError({code:'23514',constraint:'other'}).code,PERSISTENCE_CODES.INVALID);
});

test('neighbouring failure classes keep their meaning',()=>{
 assert.equal(classifyError({code:'23505',message:'duplicate'}).code,PERSISTENCE_CODES.CONFLICT);
 assert.equal(classifyError({code:'23505',message:'duplicate'}).detail.transactionRetryable,undefined);
 assert.equal(classifyError({code:'55P03',message:'lock timeout'}).code,PERSISTENCE_CODES.TIMEOUT);
 assert.equal(classifyError({code:'57P01',message:'admin shutdown'}).code,PERSISTENCE_CODES.UNAVAILABLE);
 assert.equal(classifyError({code:'XX000',message:'internal error'}).code,PERSISTENCE_CODES.UNAVAILABLE);
});


test('constraint failures preserve their PostgreSQL SQLSTATE for diagnosis',()=>{
 for(const code of ['23514','23503','23502','22P02','22007']){
  const failure=classifyError({code,message:`constraint ${code}`});
  assert.equal(failure.code,PERSISTENCE_CODES.INVALID,code);
  assert.equal(failure.detail.pgCode,code,code);
 }
});
