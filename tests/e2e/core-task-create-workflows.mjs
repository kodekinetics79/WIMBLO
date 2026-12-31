import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {chromium} from 'playwright-core';
import {createProductionHarness} from './production-harness.mjs';
import {closeCoreAcceptance} from './core-acceptance.mjs';
import {login, openPeople, responseFor, noOverflow} from './core-journey.mjs';

const require = createRequire(import.meta.url);
const axeSource = readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
const form = page => page.getByRole('form', {name: 'Create task', exact: true});
const dueLabel = 'Due date and time (America/New_York)';
const reminderLabel = 'Reminder date and time (America/New_York)';
const iso = value => value === null ? null : new Date(value).toISOString();
async function result(pending, status) {
  const response = await pending, body = await response.json();
  assert.equal(response.status(), status, JSON.stringify(body));
  return body;
}
async function facts(harness, tenantId, taskId) {
  return harness.tenantPool.withTenantSession(tenantId, async session => ({
    tasks: (await session.query('SELECT task_id,subject_id,title,details,status,owner_identity_id,due_at,reminder_at,version FROM crm_tasks WHERE task_id=$1', [taskId])).rows,
    events: (await session.query('SELECT action,actor_identity_id FROM crm_task_events WHERE task_id=$1 ORDER BY occurred_at,event_id', [taskId])).rows,
    jobs: (await session.query("SELECT job_id,idempotency_key,payload,state,available_at,attempts,completed_at FROM wimblo_platform.durable_jobs WHERE tenant_id=$1 AND kind='crm.task_reminder' AND payload->>'taskId'=$2", [tenantId, taskId])).rows,
  }));
}
function assertPersisted(value, body, partyId, actorId) {
  assert.equal(value.tasks.length, 1);
  const row = value.tasks[0];
  assert.deepEqual({taskId: row.task_id, title: row.title, details: row.details, ownerIdentityId: row.owner_identity_id,
    dueAt: iso(row.due_at), reminderAt: iso(row.reminder_at)}, body);
  assert.equal(row.subject_id, partyId); assert.equal(row.version, 1); assert.equal(row.status, 'open');
  assert.deepEqual(value.events, [{action: 'created', actor_identity_id: actorId}]);
  assert.equal(value.jobs.length, 1);
  const job = value.jobs[0];
  assert.deepEqual(job.payload, {taskId: body.taskId, subjectId: partyId, expectedTaskVersion: 1});
  assert.equal(job.idempotency_key, `crm.task-reminder:${body.taskId}:1`);
  assert.equal(iso(job.available_at), body.reminderAt); assert.equal(job.state, 'ready');
  assert.equal(job.attempts, 0); assert.equal(job.completed_at, null);
  return {jobId: job.job_id, expectedTaskVersion: 1, availableAt: body.reminderAt, state: job.state, attempts: job.attempts};
}
async function audit(page, target, state) {
  // Put the audited content below the sticky navigation before measuring color.
  await target.evaluate(element => {
    const header = document.querySelector('.prod-topbar');
    window.scrollBy(0, element.getBoundingClientRect().top - (header?.getBoundingClientRect().bottom || 0) - 24);
  });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.evaluate(axeSource);
  const report = await target.evaluate(element => window.axe.run(element, {
    runOnly: {type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa']},
  }));
  const violations = report.violations.map(item => ({id: item.id, targets: item.nodes.map(node => node.target)}));
  assert.deepEqual(violations, [], `${state} accessibility`);
  return {state, engine: `axe-core ${report.testEngine.version}`, violations: violations.length, passes: report.passes.length,
    incomplete: report.incomplete.length, incompleteDetails: report.incomplete.map(item => ({id: item.id,
      nodes: item.nodes.map(node => ({target: node.target, summary: node.failureSummary}))}))};
}
const openTaskForm = page => page.locator('[data-action="task"]').click();
async function fillDraft(page, draft, dueLocal, reminderLocal) {
  await openTaskForm(page);
  await form(page).getByLabel('Task title', {exact: true}).fill(draft.title);
  await form(page).getByRole('textbox', {name: 'Task details', exact: true}).fill(draft.details);
  await form(page).getByRole('combobox', {name: 'Task owner', exact: true}).selectOption(draft.ownerIdentityId);
  await form(page).getByLabel(dueLabel, {exact: true}).fill(dueLocal);
  await form(page).getByLabel(reminderLabel, {exact: true}).fill(reminderLocal);
}
async function assertDraft(page, draft, dueLocal, reminderLocal) {
  assert.equal(await form(page).getByLabel('Task title', {exact: true}).inputValue(), draft.title);
  assert.equal(await form(page).getByRole('textbox', {name: 'Task details', exact: true}).inputValue(), draft.details);
  assert.equal(await form(page).getByRole('combobox', {name: 'Task owner', exact: true}).inputValue(), draft.ownerIdentityId);
  assert.equal(await form(page).getByLabel(dueLabel, {exact: true}).inputValue(), dueLocal);
  assert.equal(await form(page).getByLabel(reminderLabel, {exact: true}).inputValue(), reminderLocal);
}
async function confirmed(page) {
  await page.getByRole('status').filter({hasText: 'Task created.'}).waitFor();
  assert.equal(await form(page).count(), 0, 'the form closes once the task is saved');
  await openTaskForm(page);
  for (const label of ['Task title', dueLabel, reminderLabel]) assert.equal(await form(page).getByLabel(label, {exact: true}).inputValue(), '');
  assert.equal(await form(page).getByRole('textbox', {name: 'Task details', exact: true}).inputValue(), '');
  assert.equal(await form(page).getByRole('button', {name: 'Check task creation', exact: true}).count(), 0);
}
async function selectParty(page, party) {
  await page.locator('.party-list').getByRole('button').filter({hasText: party.displayName}).click();
  await page.getByRole('heading', {name: party.displayName, exact: true}).waitFor();
}
async function selectTask(page, taskId) {
  const read = responseFor(page, `/api/crm/tasks/${taskId}`, 'GET');
  await page.getByRole('combobox', {name: 'Saved task', exact: true}).selectOption(taskId);
  const {task} = await result(read, 200);
  await page.getByRole('region', {name: 'Task details editor', exact: true}).locator('p[data-version="1"]').waitFor();
  return task;
}

// Production UI/API/PG. Only the two explicitly named network-failure cases
// intercept traffic; successful responses are never synthesized or fulfilled.
// Task times are typed in the workspace zone, not the browser's.
async function useNewYorkWorkspace(page) {
  assert.equal(await page.evaluate(async () => {
    const me = await (await fetch('/api/auth/me')).json(), {settings} = await (await fetch('/api/crm/settings')).json();
    const {version, brandingName, locale, defaultCurrency} = settings;
    return (await fetch('/api/crm/settings', {method: 'PUT', headers: {'Content-Type': 'application/json', 'X-CSRF-Token': me.csrfToken},
      body: JSON.stringify({expectedVersion: version, brandingName, locale, defaultCurrency, displayTimezone: 'America/New_York'})})).status;
  }), 200);
  await page.reload();
}

export async function runCoreTaskCreate({root, chrome}) {
  let harness, cleanupHarness, browser, stopping = false;
  const journeys = [];
  const interrupted = async () => {
    if (stopping) return; stopping = true;
    try {await closeCoreAcceptance(browser, cleanupHarness);} catch (error) {console.error(`Task creation cleanup: ${error.message}`);}
    process.exit(130);
  };
  process.once('SIGINT', interrupted); process.once('SIGTERM', interrupted);
  try {
    harness = await createProductionHarness(root, cleanup => {cleanupHarness = cleanup;});
    browser = await chromium.launch({executablePath: chrome, headless: true,
      args: ['--disable-background-networking','--ignore-certificate-errors', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    for (const viewport of [{name: 'desktop', width: 1440, height: 900}, {name: 'mobile', width: 390, height: 844}]) {
      console.log(`Core task create: ${viewport.name} starting`);
      const account = harness.accounts[viewport.name], mobile = viewport.name === 'mobile';
      const options = {viewport: {width: viewport.width, height: viewport.height}, isMobile: mobile, hasTouch: mobile,
        ignoreHTTPSErrors: true, serviceWorkers: 'block', timezoneId: 'America/New_York'};
      const context = await browser.newContext(options); context.setDefaultTimeout(15_000);
      const errors = [], remote = [], serverErrors = [], posts = [], axe = [];
      const observe = observed => observed.on('page', page => {
        page.on('pageerror', error => errors.push(error.message));
        page.on('request', request => {
          const url = new URL(request.url());
          if (url.origin !== harness.origin) remote.push(url.origin);
          if (request.method() === 'POST' && /^\/api\/crm\/subjects\/[^/]+\/tasks$/.test(url.pathname)) posts.push(request.postDataJSON());
        });
        page.on('response', response => {if (response.status() >= 500) serverErrors.push(`${response.status()} ${new URL(response.url()).pathname}`);});
      });
      observe(context);
      try {
        const initial = await harness.tenantPool.withTenantSession(account.tenantId, session => session.query('SELECT (SELECT count(*)::int FROM parties) AS parties,(SELECT count(*)::int FROM crm_tasks) AS tasks'));
        assert.deepEqual(initial.rows[0], {parties: 0, tasks: 0});
        const page = await context.newPage(); await login(page, harness.origin, account.owner, 'owner'); await useNewYorkWorkspace(page); await openPeople(page, mobile);
        await page.getByRole('heading', {name: 'No relationships yet', exact: true}).waitFor();
        await page.getByRole('button', {name: 'Add relationship', exact: true}).click();
        const relationshipForm = page.getByRole('form', {name: 'Add relationship', exact: true});
        const displayName = `Task creation ${viewport.name} ${randomUUID()}`;
        await relationshipForm.getByLabel('Display name', {exact: true}).fill(displayName);
        await relationshipForm.getByLabel('First name', {exact: true}).fill('Task');
        await relationshipForm.getByLabel('Last name', {exact: true}).fill(displayName);
        const creatingParty = responseFor(page, '/api/crm/people', 'POST');
        await relationshipForm.getByRole('button', {name: 'Create relationship', exact: true}).click();
        const {party} = await result(creatingParty, 201);
        await page.getByRole('heading', {name: displayName, exact: true}).waitFor();
        const year = new Date().getUTCFullYear() + 1, dueLocal = `${year}-07-15T10:30:25.123`, reminderLocal = `${year}-07-14T09:15`;
        const draft = {title: `Create ${viewport.name} ${randomUUID()}`, details: 'Creation details persisted.\nSecond line retained.',
          ownerIdentityId: account.viewer.identityId, dueAt: `${year}-07-15T14:30:25.123Z`, reminderAt: `${year}-07-14T13:15:00.000Z`};
        await fillDraft(page, draft, dueLocal, reminderLocal);
        await form(page).getByText('Reminders appear in this record’s timeline.', {exact: true}).waitFor();
        await form(page).getByLabel('Task title', {exact: true}).focus(); await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(() => document.activeElement.name), 'taskOwner');
        await noOverflow(page); axe.push(await audit(page, form(page), 'creation-draft'));
        const taskPath = `/api/crm/subjects/${party.partyId}/tasks`;
        const creating = responseFor(page, taskPath, 'POST');
        await form(page).getByRole('button', {name: 'Create task', exact: true}).click();
        const {task} = await result(creating, 201); await confirmed(page);
        assert.deepEqual(posts[0], {taskId: task.taskId, ...draft}); assert.equal(task.version, 1);
        const saved = await facts(harness, account.tenantId, task.taskId);
        const durableReminder = assertPersisted(saved, posts[0], party.partyId, account.owner.identityId);
        await page.reload(); await selectParty(page, party); const reloaded = await selectTask(page, task.taskId);
        for (const [key, value] of Object.entries(draft)) assert.equal(reloaded[key], value);
        const editor = page.getByRole('form', {name: 'Edit task details', exact: true});
        assert.equal(await editor.getByRole('textbox', {name: 'Task details', exact: true}).inputValue(), draft.details);
        assert.equal(await editor.getByRole('combobox', {name: 'Task owner', exact: true}).inputValue(), draft.ownerIdentityId);
        assert.equal(await editor.getByLabel(dueLabel, {exact: true}).inputValue(), dueLocal);
        assert.equal(await editor.getByLabel(reminderLabel, {exact: true}).inputValue(), reminderLocal);
        assert.deepEqual(await facts(harness, account.tenantId, task.taskId), saved);

        const recovery = [];
        for (const mode of ['committed-abort', 'pre-dispatch-abort']) {
          const next = {...draft, title: `${mode} ${viewport.name}`, ownerIdentityId: account.owner.identityId};
          await fillDraft(page, next, dueLocal, reminderLocal);
          // C-TASK-01: browsing saved work cannot overwrite the independent draft owner.
          await selectTask(page, task.taskId); await assertDraft(page, next, dueLocal, reminderLocal);
          let intercepted, backendStatus = null, interceptionError;
          const abort = async route => {
            if (route.request().method() !== 'POST') return route.continue();
            intercepted = route.request().postDataJSON();
            try {
              if (mode === 'committed-abort') {
                const actual = await route.fetch({maxRetries: 0}); backendStatus = actual.status();
                assert.equal(backendStatus, 201); assert.equal((await actual.json()).task.taskId, intercepted.taskId);
                await actual.dispose();
              }
            } catch (error) {interceptionError = error;}
            finally {await route.abort('failed');}
          };
          await page.route(`**${taskPath}`, abort);
          const count = posts.length;
          try {
            await form(page).getByRole('button', {name: 'Create task', exact: true}).click();
            await form(page).getByRole('button', {name: 'Check task creation', exact: true}).waitFor();
          } finally {await page.unroute(`**${taskPath}`, abort);}
          if (interceptionError) throw interceptionError;
          assert.ok(intercepted); assert.equal(posts.length, count + 1);
          assert.deepEqual(intercepted, {taskId: intercepted.taskId, ...next});
          await assertDraft(page, next, dueLocal, reminderLocal);
          assert.equal(await form(page).getByLabel('Task title', {exact: true}).isDisabled(), true);
          assert.equal(await page.getByRole('status').filter({hasText: 'Task created.'}).count(), 0);
          await selectTask(page, task.taskId); await assertDraft(page, next, dueLocal, reminderLocal);
          await noOverflow(page); axe.push(await audit(page, form(page), mode));
          const beforeCheck = await facts(harness, account.tenantId, intercepted.taskId);
          assert.equal(beforeCheck.tasks.length, mode === 'committed-abort' ? 1 : 0);
          const checkStatus = mode === 'committed-abort' ? 200 : 404;
          const checking = responseFor(page, `/api/crm/tasks/${intercepted.taskId}`, 'GET');
          await form(page).getByRole('button', {name: 'Check task creation', exact: true}).click();
          await result(checking, checkStatus);
          assert.equal(posts.length, count + 1, 'No automatic POST while checking');
          if (mode === 'pre-dispatch-abort') {
            await form(page).getByRole('button', {name: 'Retry same task creation', exact: true}).waitFor();
            await assertDraft(page, next, dueLocal, reminderLocal);
            const retry = responseFor(page, taskPath, 'POST');
            await form(page).getByRole('button', {name: 'Retry same task creation', exact: true}).click();
            await result(retry, 201); assert.deepEqual(posts.at(-1), intercepted);
          }
          await confirmed(page);
          assert.equal(posts.length, count + (mode === 'committed-abort' ? 1 : 2));
          const persisted = await facts(harness, account.tenantId, intercepted.taskId);
          const job = assertPersisted(persisted, intercepted, party.partyId, account.owner.identityId);
          recovery.push({mode, taskId: intercepted.taskId, backendStatus, checkStatus, postAttempts: posts.length - count,
            version: 1, taskRows: persisted.tasks.length, durableReminder: job, draftPreserved: true, selectedTaskOwnerIndependent: true});
        }
        const viewerContext = await browser.newContext(options); viewerContext.setDefaultTimeout(15_000); observe(viewerContext);
        try {
          const viewer = await viewerContext.newPage(); await login(viewer, harness.origin, account.viewer, 'viewer'); await openPeople(viewer, mobile);
          await selectParty(viewer, party); await selectTask(viewer, task.taskId);
          assert.equal(await form(viewer).count(), 0);
          const panel = viewer.getByRole('region', {name: 'Task details editor', exact: true});
          await panel.getByText(/This task is read-only/).waitFor();
          const deniedId = randomUUID();
          const denied = await viewer.evaluate(async ({path, body}) => {
            const me = await fetch('/api/auth/me').then(response => response.json());
            const response = await fetch(path, {method: 'POST', headers: {'Content-Type': 'application/json', 'X-CSRF-Token': me.csrfToken}, body: JSON.stringify(body)});
            return {status: response.status, role: me.membership.role, csrf: Boolean(me.csrfToken)};
          }, {path: taskPath, body: {taskId: deniedId, ...draft}});
          assert.deepEqual(denied, {status: 403, role: 'viewer', csrf: true});
          assert.deepEqual(await facts(harness, account.tenantId, deniedId), {tasks: [], events: [], jobs: []});
          assert.deepEqual(await facts(harness, account.tenantId, task.taskId), saved);
          await noOverflow(viewer); axe.push(await audit(viewer, panel, 'viewer-read-only'));
        } finally {await viewerContext.close();}
        const totals = await harness.tenantPool.withTenantSession(account.tenantId, session => session.query('SELECT count(*)::int AS tasks FROM crm_tasks'));
        assert.equal(totals.rows[0].tasks, 3, 'One normal creation and two recovered creations, no duplicates');
        assert.deepEqual(errors, []); assert.deepEqual(remote, []); assert.deepEqual(serverErrors, []);
        journeys.push({viewport: viewport.name, dimensions: {width: viewport.width, height: viewport.height}, partyId: party.partyId,
          taskId: task.taskId, version: 1, details: true, ownerAssignment: true, exactIso: true, persistedReload: true,
          durableReminder, reminderDeliveryExecuted: false, committedAbortRecovery: true, preDispatchAbortRetry: true,
          sameIdRetry: true, noAutomaticRetry: true, recovery, taskRows: 3, viewerReadOnly: true, viewerWriteStatus: 403,
          noOverflow: true, keyboard: 'title-to-owner', axe});
        console.log(`Core task create: ${viewport.name} passed; 3 durable tasks, abort recovery, viewer denial, axe ${axe.map(item => `${item.state}=${item.violations}/${item.incomplete}`).join(', ')}`);
      } finally {await context.close();}
    }
    assert.equal(harness.securityEvents.filter(event => event.status >= 500).length, 0);
  } finally {
    try {await closeCoreAcceptance(browser, cleanupHarness);}
    finally {process.removeListener('SIGINT', interrupted); process.removeListener('SIGTERM', interrupted);}
  }
  return {mode: 'journey', scope: 'core-task-create-workflows', schemaVersion: harness.schemaVersion, journeys, cleanup: true,
    excluded: ['reminder processor execution', 'email delivery', 'restart durability', 'production deployment', 'whole Core acceptance']};
}
