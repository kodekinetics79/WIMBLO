import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {scheduleRequest,occurrenceDates} from '../server/production/crmReportScheduleService.js';

test('monthly repetitions clamp without losing the original day, UTC time or leap day',()=>{
 const due='2028-01-31T23:00:00.000Z';
 assert.deepEqual(occurrenceDates(due,{frequency:'monthly',count:4}),[
  due,'2028-02-29T23:00:00.000Z','2028-03-31T23:00:00.000Z','2028-04-30T23:00:00.000Z']);
 for(const [frequency,days] of [['daily',1],['weekly',7]]){
  const dates=occurrenceDates(due,{frequency,count:12});
  assert.equal(dates.length,12);
  dates.forEach((date,index)=>assert.equal(Date.parse(date),Date.parse(due)+index*days*86400000));
 }
 assert.throws(()=>occurrenceDates('9999-12-31T00:00:00Z',{frequency:'monthly',count:2}),{status:400});
});

test('report schedules reject unbounded runs, recipient injection and unknown frequencies',()=>{
 const request={reportId:randomUUID(),reportVersion:1,dueAt:'2028-01-31T00:00:00.000Z'};
 for(const recurrence of [null,{frequency:'hourly',count:3},{frequency:'daily',count:1},{frequency:'daily',count:13},
  {frequency:'daily',count:2.5},{frequency:'weekly',count:2,recipient:'other@example.test'}]){
  assert.equal(scheduleRequest.safeParse({...request,recurrence}).success,false);
 }
 assert.ok(scheduleRequest.safeParse({...request,recurrence:{frequency:'weekly',count:2}}).success);
 assert.ok(scheduleRequest.safeParse(request).success);
});
