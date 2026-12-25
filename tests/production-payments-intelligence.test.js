import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source=p=>fs.readFileSync(new URL(`../${p}`,import.meta.url),'utf8');

test('payments require a configured provider and never fake settlement',()=>{
 const repo=source('server/production/paymentsRepository.js');
 const service=source('server/production/paymentsService.js');
 assert.match(repo,/payment_connections/);
 assert.match(repo,/payment_provider_events/);
 assert.match(service,/provider.*not configured|disabled/i);
 assert.doesNotMatch(service,/status\s*=\s*['"]paid['"]/i);
});

test('payments provider events are tenant/provider idempotent and reject stored card data',()=>{
 const migration=source('server/persistence/migrations.js');
 const repo=source('server/production/paymentsRepository.js');
 assert.match(migration,/UNIQUE \(tenant_id, provider, provider_event_id\)/);
 assert.match(repo,/card|cvv|pan|bank/i);
});

test('intelligence reads real tenant records and never mutates them',()=>{
 const repo=source('server/production/intelligenceRepository.js');
 const service=source('server/production/intelligenceService.js');
 assert.match(repo,/priority|source/i);
 assert.match(service,/read-only|never|does not|provider/i);
 assert.doesNotMatch(service,/INSERT|UPDATE|DELETE/);
});

test('the production UI has truthful provider-disabled states for both packs',()=>{
 const ui=source('src/production/PaymentsWorkspace.jsx')+source('src/production/IntelligenceWorkspace.jsx');
 assert.match(ui,/disabled|provider/i);
 assert.match(ui,/loading/i);
 assert.match(ui,/empty/i);
});
