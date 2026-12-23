#!/usr/bin/env node
// Structural admission guard. It verifies the recorded state and evidence paths,
// not the truth of CI, acceptance or production observations in those records.
import {readFileSync,existsSync} from 'node:fs';
import {isAbsolute,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const states=['planned','in-progress','local-verified','integrated','accepted','released'];
const evidenceKeys=['plan','local','integrated','accepted','released'];
const rank=state=>states.indexOf(state);
const requirement=state=>Math.max(2,rank(state));
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const nonempty=value=>typeof value==='string'&&value.trim().length>0;
const validPath=path=>nonempty(path)&&!isAbsolute(path)&&!path.includes('\\')&&!path.split('/').includes('..');

export function loadLedger(){
  return JSON.parse(readFileSync(resolve(root,'docs/engineering/delivery-order.json'),'utf8'));
}
export function checkLedger(ledger,fileExists=path=>existsSync(resolve(root,path))){
  if(!object(ledger)||ledger.version!==1||!Array.isArray(ledger.milestones)||!ledger.milestones.length)throw Error('Invalid delivery ledger version or milestones.');
  const seen=new Map();
  let active=0;
  for(const m of ledger.milestones){
    if(!object(m)||!nonempty(m.id)||seen.has(m.id)||!nonempty(m.title))throw Error('Missing or duplicate milestone ID/title.');
    if(rank(m.state)<0)throw Error(`${m.id}: invalid state.`);
    if(!Array.isArray(m.dependsOn)||m.dependsOn.some(id=>!seen.has(id))||new Set(m.dependsOn).size!==m.dependsOn.length)throw Error(`${m.id}: prerequisite IDs must be unique and precede the dependent milestone (no cycles or unknown IDs).`);
    if(!Array.isArray(m.acceptance)||!m.acceptance.length||m.acceptance.some(criterion=>!nonempty(criterion)))throw Error(`${m.id}: acceptance criteria required.`);
    if(m.state==='in-progress' && ++active>1)throw Error('Only one active milestone is allowed.');
    if(rank(m.state)>0){
      for(const id of m.dependsOn)if(rank(seen.get(id).state)<requirement(m.state))throw Error(`${m.id}: prerequisite ${id} has not reached ${states[requirement(m.state)]}.`);
      if(!object(m.evidence))throw Error(`${m.id}: evidence records required.`);
      for(const key of evidenceKeys.slice(0,rank(m.state))){
        const path=m.evidence[key];
        if(!validPath(path)||!fileExists(path))throw Error(`${m.id}: missing or invalid ${key} evidence file.`);
      }
    }
    seen.set(m.id,m);
  }
  return ledger;
}

export function decide(ledger,action,id){
  const milestones=ledger.milestones,byId=new Map(milestones.map(m=>[m.id,m]));
  const depsAt=(m,min)=>m.dependsOn.filter(dep=>rank(byId.get(dep).state)<min);
  const active=milestones.find(m=>m.state==='in-progress');
  const next=active||milestones.find(m=>m.state==='planned'&&!depsAt(m,2).length);
  if(action==='next')return {allowed:Boolean(next),id:next?.id??null,reason:next?next.title:'No eligible development milestone.'};
  const m=byId.get(id);
  if(!m)return {allowed:false,id,reason:'Unknown milestone.'};
  if(action==='start'){
    if(m.id!==next?.id)return {allowed:false,id,reason:`Resume/start ${next?.id??'no eligible milestone'} first.`};
    return {allowed:true,id,reason:'Local prerequisite evidence recorded. Verify exact candidate ancestry and begin/resume the approved milestone.'};
  }
  const gate=action==='merge'?{state:'local-verified',minimum:3}:action==='release'?{state:'accepted',minimum:5}:null;
  if(!gate)return {allowed:false,id,reason:'Unknown action.'};
  if(m.state!==gate.state)return {allowed:false,id,reason:`Expected ${gate.state}; recorded ${m.state}.`};
  const blockers=depsAt(m,gate.minimum);
  if(blockers.length)return {allowed:false,id,reason:`Prerequisites must reach ${states[gate.minimum]}: ${blockers.join(', ')}.`};
  return {allowed:true,id,reason:'Structural gate eligible only. Independently verify current CI, approvals, acceptance and operational readiness as applicable.'};
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{
    const ledger=checkLedger(loadLedger());
    const args=process.argv.slice(2);
    if(args.length===0){
      const next=decide(ledger,'next');
      console.log(`Delivery order valid: ${ledger.milestones.length} milestones. Next: ${next.id??'none'} — ${next.reason}`);
      console.log('Recorded evidence-path and dependency check only; not independent release certification.');
    }else{
      if(args.length!==2||!['--start','--merge','--release'].includes(args[0]))throw Error('Usage: check-delivery-order [--start|--merge|--release <milestone-id>]');
      const result=decide(ledger,args[0].slice(2),args[1]);
      console.log(`${result.allowed?'ELIGIBLE':'HOLD'} ${result.id}: ${result.reason}`);
      if(!result.allowed)process.exitCode=1;
    }
  }catch(error){console.error(error.message);process.exitCode=1;}
}
