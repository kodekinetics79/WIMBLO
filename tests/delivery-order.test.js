import test from 'node:test';
import assert from 'node:assert/strict';
import {checkLedger, decide, loadLedger} from '../scripts/check-delivery-order.mjs';

const rankEvidence={plan:'plan.md',local:'local.md',integrated:'integrated.md',accepted:'accepted.md',released:'released.md'};
const entry=(id,dependsOn=[],state='planned',evidence={})=>({id,title:id,dependsOn,state,evidence,acceptance:['Prove the workflow.']});
const ledger=(...milestones)=>({version:1,milestones});
const validate=l=>checkLedger(l,()=>true);

test('actual Wimblo ledger is valid and contains a locally admissible next milestone',()=>{
  const current=loadLedger();
  assert.doesNotThrow(()=>checkLedger(current));
  assert.ok(decide(current,'next').id || current.milestones.every(m=>m.state!=='planned'));
});
test('dependency definitions cannot be unknown, cyclic, duplicated or ordered after a dependent',()=>{
  for(const invalid of [
    ledger(entry('A',['X'])),
    ledger(entry('A',['B']),entry('B',['A'])),
    ledger(entry('A'),entry('A')),
    ledger(entry('A'),entry('B',['A','A'])),
    ledger(entry('B',['A']),entry('A'))
  ])assert.throws(()=>validate(invalid));
});
test('state advancement requires evidence and the equivalent dependency state',()=>{
  assert.throws(()=>validate(ledger(entry('A',[],'local-verified',{plan:'plan.md'}))),/local/);
  assert.throws(()=>validate(ledger(entry('A'),entry('B',['A'],'in-progress',{plan:'plan.md'}))),/prerequisite/);
  assert.throws(()=>validate(ledger(entry('A',[],'local-verified',rankEvidence),entry('B',['A'],'integrated',rankEvidence))),/prerequisite/);
  assert.throws(()=>checkLedger(ledger(entry('A',[],'in-progress',{plan:'missing.md'})),()=>false),/evidence file/);
});
test('priority and one-active-milestone gates refuse starting later work',()=>{
  const l=ledger(entry('A',[],'local-verified',rankEvidence),entry('B',['A']),entry('C',['A']));
  validate(l);
  assert.equal(decide(l,'next').id,'B');
  assert.equal(decide(l,'start','B').allowed,true);
  assert.equal(decide(l,'start','C').allowed,false);
  const running=ledger(entry('A',[],'local-verified',rankEvidence),entry('B',['A'],'in-progress',rankEvidence),entry('C',['A']));
  assert.equal(decide(running,'next').id,'B');
  assert.equal(decide(running,'start','C').allowed,false);
  assert.throws(()=>validate(ledger(entry('A',[],'in-progress',rankEvidence),entry('B',[],'in-progress',rankEvidence))),/one active/);
});
test('local verification permits the next development slice but not a dependent merge or release',()=>{
  const l=ledger(entry('A',[],'local-verified',rankEvidence),entry('B',['A'],'local-verified',rankEvidence));
  validate(l);
  assert.equal(decide(l,'merge','A').allowed,true);
  assert.equal(decide(l,'merge','B').allowed,false);
  assert.equal(decide(l,'release','A').allowed,false);
  const integrated=ledger(entry('A',[],'integrated',rankEvidence),entry('B',['A'],'local-verified',rankEvidence));
  assert.equal(decide(integrated,'merge','B').allowed,true);
  const accepted=ledger(entry('A',[],'accepted',rankEvidence),entry('B',['A'],'accepted',rankEvidence));
  assert.equal(decide(accepted,'release','B').allowed,false);
  const released=ledger(entry('A',[],'released',rankEvidence),entry('B',['A'],'accepted',rankEvidence));
  assert.equal(decide(released,'release','B').allowed,true);
});
test('untrusted ledger evidence cannot point outside the repository',()=>{
  assert.throws(()=>validate(ledger(entry('A',[],'in-progress',{plan:'../external.md'}))),/evidence file/);
});
