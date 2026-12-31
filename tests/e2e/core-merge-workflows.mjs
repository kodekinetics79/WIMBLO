import {createParty} from './core-workspace-browser.mjs';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {chromium} from 'playwright-core';
import {createProductionHarness} from './production-harness.mjs';
import {closeCoreAcceptance} from './core-acceptance.mjs';
import {login, openPeople, responseFor, noOverflow} from './core-journey.mjs';
import {funds} from '../integration/partyMergeFixture.js';

const require = createRequire(import.meta.url);
const axeSource = readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
const panel = page => page.getByRole('region', {name: 'Duplicate review and merge', exact: true});
const earlierRecords = (page, type = 'person') => page.getByRole('region', {name: `Earlier records of this ${type}`, exact: true});
const earlierRecord = (page, party, type) => earlierRecords(page, type).getByRole('button', {name: new RegExp(`^${party.displayName} · merged `)});
const heading = (page, party) => page.getByRole('heading', {level: 2, name: party.displayName, exact: true}).and(page.locator(':focus'));
const reason = 'Reviewed both original records and confirmed this survivor explicitly.';
async function result(pending, status = 200) {
  const response = await pending, body = await response.json();
  assert.equal(response.status(), status, JSON.stringify(body)); return body;
}
async function selectParty(page, party) {
  await page.locator('.party-list').getByRole('button').filter({hasText: party.displayName}).click();
  await page.getByRole('heading', {name: party.displayName, exact: true}).waitFor();
  await panel(page).waitFor();
}
async function review(page, target, manual = false) {
  if (manual) {
    await panel(page).getByLabel('Search actual records', {exact: true}).fill(target.displayName);
    const search = page.waitForResponse(response => new URL(response.url()).pathname === '/api/crm/parties'
      && new URL(response.url()).searchParams.get('search') === target.displayName);
    await panel(page).getByRole('button', {name: 'Search records', exact: true}).click();
    const body = await result(search); assert.ok(body.parties.some(row => row.partyId === target.partyId));
  }
  await panel(page).getByRole('combobox', {name: 'Survivor record', exact: true}).selectOption(target.partyId);
  const pending = responseFor(page, '/api/crm/merges/preview', 'POST');
  await panel(page).getByRole('button', {name: 'Preview merge', exact: true}).press('Enter');
  const body = await result(pending);
  await panel(page).getByRole('heading', {name: 'Review the direction', exact: true}).and(page.locator(':focus')).waitFor();
  assert.equal(body.target.partyId, target.partyId); return body;
}
async function approve(page) {
  await panel(page).getByRole('textbox', {name: 'Reason for merging', exact: true}).fill(reason);
  await panel(page).getByRole('checkbox').check();
}
async function committed(page, receipt) {
  await panel(page).getByText(/Retained original:/).waitFor();
  await panel(page).getByRole('button', {name: 'Open survivor', exact: true}).waitFor();
  assert.equal(await page.locator('#relationship-actions').count(), 0, 'a merged record offers no actions');
  assert.equal(await panel(page).getByRole('button', {name: 'Commit merge', exact: true}).count(), 0);
  assert.equal(receipt.source.status, 'merged'); assert.equal(receipt.target.status, 'active');
}
async function snapshot(harness, tenantId, ids) {
  return harness.tenantPool.withTenantSession(tenantId, async session => {
    const rows = async (table, where, values = [ids]) => (await session.query(`SELECT to_jsonb(r) AS row FROM ${table} r WHERE ${where} ORDER BY to_jsonb(r)::text`, values)).rows.map(row => row.row);
    return {
      parties: await rows('parties', 'party_id=ANY($1::uuid[])'),
      people: await rows('people', 'party_id=ANY($1::uuid[])'),
      organizations: await rows('organizations', 'party_id=ANY($1::uuid[])'),
      subjects: await rows('crm_subjects', 'party_id=ANY($1::uuid[])'),
      contacts: await rows('contact_points', 'party_id=ANY($1::uuid[])'),
      events: await rows('party_events', "target_type='party' AND target_id=ANY($1::uuid[])"),
      ledger: await rows('crm_party_merges', 'source_party_id=ANY($1::uuid[]) OR target_party_id=ANY($1::uuid[])'),
      mergeAudit: await rows('wimblo_platform.sensitive_audit', "action='party.merge.committed' AND target_type='party' AND target_id=ANY($1::text[])"),
    };
  });
}
function assertMerged(before, after, receipt, actorId) {
  assert.equal(after.parties.length, 2); assert.equal(after.subjects.length, 2); assert.equal(after.ledger.length, 1);
  assert.deepEqual(after.people, before.people); assert.deepEqual(after.organizations, before.organizations); assert.deepEqual(after.contacts, before.contacts);
  const ledger = after.ledger[0];
  assert.equal(ledger.merge_id, receipt.merge.mergeId); assert.equal(ledger.actor_identity_id, actorId); assert.equal(ledger.reason, reason);
  assert.equal(ledger.source_party_id, receipt.source.partyId); assert.equal(ledger.target_party_id, receipt.target.partyId);
  assert.deepEqual(ledger.source_snapshot.party, before.parties.find(row => row.party_id === receipt.source.partyId));
  assert.deepEqual(ledger.target_snapshot.party, before.parties.find(row => row.party_id === receipt.target.partyId));
  assert.equal(before.mergeAudit.length, 0); assert.equal(after.mergeAudit.length, 1);
  assert.equal(after.mergeAudit[0].details.mergeId, receipt.merge.mergeId);
  for (const old of before.parties) {
    const row = after.parties.find(value => value.party_id === old.party_id);
    const {version: oldVersion, updated_at: oldUpdated, status: oldStatus, ...original} = old;
    const {version, updated_at, status, ...retained} = row;
    assert.deepEqual(retained, original); assert.equal(version, oldVersion + 1);
    assert.equal(status, row.party_id === receipt.source.partyId ? 'merged' : oldStatus);
  }
  for (const old of before.subjects) {
    const row = after.subjects.find(value => value.subject_id === old.subject_id);
    const {version: oldVersion, updated_at: oldUpdated, ...original} = old;
    const {version, updated_at, ...retained} = row;
    assert.deepEqual(retained, original); assert.equal(version, oldVersion + 1);
  }
  for (const event of before.events) assert.deepEqual(after.events.find(value => value.event_id === event.event_id), event);
  assert.deepEqual(after.events.filter(row => !before.events.some(old => old.event_id === row.event_id)).map(row => row.action).sort(), ['party.merge_received', 'party.merged']);
}
// What a merge must not leave behind: the history a person brings to the survivor.
async function giveHistory(harness, account, partyId) {
  const tx = work => harness.tenantPool.withTransaction(account.tenantId, async session => {
    await session.query("SELECT set_config('wimblo.actor_identity_id',$1,true)", [account.owner.identityId]); return work(session);
  });
  const w = {tenantId: account.tenantId, identityId: account.owner.identityId, tx, q: (text, values) => tx(session => session.query(text, values))};
  const money = await funds(null, w); await money.gift(partyId, 10001);
}
const relate = (harness, tenantId, from, to) => harness.tenantPool.withTransaction(tenantId, session => session.query(
  "INSERT INTO relationships(tenant_id,relationship_id,from_party_id,to_party_id,type,effective_from) VALUES($1,$2,$3,$4,'other','2025-01-01')", [tenantId, randomUUID(), from, to]));
// The main path by keyboard: the next control must be reached with Tab alone.
async function tabTo(page, locator) {
  for (let presses = 0; presses < 40; presses++) {
    if (await locator.evaluate(element => element === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  assert.fail(`Not reachable with Tab: ${await locator.evaluate(element => element.outerHTML.slice(0, 120))}`);
}
async function audit(page, state, region = panel(page)) {
  await region.evaluate(element => {
    const top = document.querySelector('.prod-topbar')?.getBoundingClientRect().bottom || 0;
    window.scrollBy(0, element.getBoundingClientRect().top - top - 24);
  });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.evaluate(axeSource);
  const report = await region.evaluate(element => window.axe.run(element, {runOnly: {type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa']}}));
  const details = rows => rows.map(row => ({id: row.id, nodes: row.nodes.map(node => ({target: node.target, summary: node.failureSummary}))}));
  assert.deepEqual(details(report.violations), [], `${state}: axe violations`);
  assert.deepEqual(details(report.incomplete), [], `${state}: incomplete axe audit requires a separate manual disposition, never a fabricated zero`);
  await noOverflow(page);
  return {state, engine: `axe-core ${report.testEngine.version}`, violations: report.violations.length, incomplete: report.incomplete.length,
    passes: report.passes.length, incompleteDetails: details(report.incomplete)};
}

// Source prepared for the real production harness. Invoke only after the parent
// confirms the merge PostgreSQL contract is green. No seeds or success fixtures.
export async function runCoreMerge({root, chrome}) {
  let harness, cleanupHarness, browser, stopping = false;
  const journeys = [];
  const interrupted = async () => {
    if (stopping) return; stopping = true;
    try {await closeCoreAcceptance(browser, cleanupHarness);} catch (error) {console.error(`Core merge cleanup: ${error.message}`);}
    process.exit(130);
  };
  process.once('SIGINT', interrupted); process.once('SIGTERM', interrupted);
  try {
    harness = await createProductionHarness(root, cleanup => {cleanupHarness = cleanup;}, {includeFundraising: true});
    browser = await chromium.launch({executablePath: chrome, headless: true,
      args: ['--disable-background-networking','--ignore-certificate-errors', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    for (const viewport of [{name: 'desktop', width: 1440, height: 900}, {name: 'mobile', width: 320, height: 844}]) {
      const mobile = viewport.name === 'mobile', account = harness.accounts[viewport.name], type = mobile ? 'organization' : 'person';
      const options = {viewport: {width: viewport.width, height: viewport.height}, isMobile: mobile, hasTouch: mobile, ignoreHTTPSErrors: true, serviceWorkers: 'block'};
      const context = await browser.newContext(options); context.setDefaultTimeout(15_000);
      const errors = [], remote = [], serverErrors = [], writes = [], axe = [];
      const observe = observed => observed.on('page', page => {
        page.on('pageerror', error => errors.push(error.message));
        page.on('request', request => {
          const url = new URL(request.url()); if (url.origin !== harness.origin) remote.push(url.origin);
          if (url.pathname === '/api/crm/merges' && request.method() === 'POST') writes.push({body: request.postDataJSON(), key: request.headers()['idempotency-key']});
        });
        page.on('response', response => {if (response.status() >= 500) serverErrors.push(`${response.status()} ${new URL(response.url()).pathname}`);});
      });
      observe(context);
      try {
        console.log(`Core merge: ${viewport.name} starting`);
        const initial = await harness.tenantPool.withTenantSession(account.tenantId, session => session.query('SELECT (SELECT count(*)::int FROM parties) AS parties,(SELECT count(*)::int FROM crm_party_merges) AS merges'));
        assert.deepEqual(initial.rows[0], {parties: 0, merges: 0});
        const page = await context.newPage(); await login(page, harness.origin, account.owner, 'owner'); await openPeople(page, mobile);
        const suffix = randomUUID(), source = await createParty(page, type, `Élodie 王 ${suffix}`), target = await createParty(page, type, `Élodie 王 ${suffix}`);
        const candidates = page.waitForResponse(response => new URL(response.url()).pathname === `/api/crm/parties/${source.partyId}/duplicates`);
        await selectParty(page, source);
        const suggested = await result(candidates); assert.ok(suggested.candidates.some(row => row.partyId === target.partyId));
        assert.equal(await panel(page).getByRole('combobox', {name: 'Survivor record', exact: true}).inputValue(), '');
        const normalPreview = await review(page, target); assert.equal(normalPreview.eligible, true);
        assert.equal(normalPreview.source.partyId, source.partyId); assert.equal(normalPreview.source.version, source.version);
        const before = await snapshot(harness, account.tenantId, [source.partyId, target.partyId]);
        axe.push(await audit(page, 'eligible-human-review')); await approve(page);
        const normalCommit = responseFor(page, '/api/crm/merges', 'POST'); await panel(page).getByRole('button', {name: 'Commit merge', exact: true}).click();
        const normal = await result(normalCommit); await committed(page, normal);
        await panel(page).getByText(/Retained original:/).and(page.locator(':focus')).waitFor();
        const after = await snapshot(harness, account.tenantId, [source.partyId, target.partyId]); assertMerged(before, after, normal, account.owner.identityId);
        await page.reload(); await selectParty(page, source); await committed(page, normal);
        assert.deepEqual(await snapshot(harness, account.tenantId, [source.partyId, target.partyId]), after);
        axe.push(await audit(page, 'retained-original'));
        await panel(page).getByRole('button', {name: 'Open survivor', exact: true}).click();
        await heading(page, target).waitFor();
        await earlierRecord(page, source, type).waitFor();
        // A link to the merged record opens the survivor, says so, and puts the survivor's address and name in front.
        await page.goto(`${harness.origin}/?view=people&id=${source.partyId}`);
        await page.getByText(`You opened ${source.displayName} (merged). Showing the current record.`, {exact: true}).waitFor();
        await page.getByRole('heading', {level: 2, name: target.displayName, exact: true}).and(page.locator(':focus')).waitFor();
        assert.equal(new URL(page.url()).searchParams.get('id'), target.partyId);
        console.log(`Core merge: ${viewport.name} normal merge, retained reload and survivor navigation verified`);

        const staleSource = await createParty(page, type, `Manual source ${suffix}`), staleTarget = await createParty(page, type, `Manual survivor ${suffix}`);
        await selectParty(page, staleSource); const stalePreview = await review(page, staleTarget, true); assert.equal(stalePreview.eligible, true); await approve(page);
        const second = await context.newPage(); await second.goto(harness.origin); await openPeople(second, mobile); await selectParty(second, staleTarget);
        await second.locator('[data-action="edit"]').click();
        const edit = second.getByRole('form', {name: 'Edit relationship', exact: true});
        await edit.getByLabel('Display name', {exact: true}).fill(`${staleTarget.displayName} revised`);
        const changing = responseFor(second, `/api/crm/parties/${staleTarget.partyId}`, 'PATCH');
        await edit.getByRole('button', {name: 'Save relationship', exact: true}).click(); const {party: changedTarget} = await result(changing); await second.close();
        const staleBefore = await snapshot(harness, account.tenantId, [staleSource.partyId, staleTarget.partyId]);
        const conflict = responseFor(page, '/api/crm/merges', 'POST'); await panel(page).getByRole('button', {name: 'Commit merge', exact: true}).click(); await result(conflict, 409);
        await panel(page).getByRole('alert').filter({hasText: 'new review'}).waitFor();
        await panel(page).getByRole('button', {name: 'Preview merge', exact: true}).and(page.locator(':focus')).waitFor();
        assert.equal(await panel(page).getByRole('textbox', {name: 'Reason for merging', exact: true}).inputValue(), reason);
        assert.equal(await panel(page).getByRole('button', {name: 'Commit merge', exact: true}).count(), 0);
        assert.deepEqual(await snapshot(harness, account.tenantId, [staleSource.partyId, staleTarget.partyId]), staleBefore);
        axe.push(await audit(page, 'stale-review'));
        const freshPending = responseFor(page, '/api/crm/merges/preview', 'POST'); await panel(page).getByRole('button', {name: 'Preview merge', exact: true}).click();
        const fresh = await result(freshPending); assert.equal(fresh.target.version, changedTarget.version);
        assert.equal(await panel(page).getByRole('checkbox').isChecked(), false); await approve(page);
        let actual, interceptionError;
        const abortCommitted = async route => {
          try {const response = await route.fetch({maxRetries: 0}); assert.equal(response.status(), 200); actual = await response.json(); await response.dispose();}
          catch (error) {interceptionError = error;} finally {await route.abort('failed');}
        };
        await page.route('**/api/crm/merges', abortCommitted); const beforeAbortCount = writes.length;
        try {
          await panel(page).getByRole('button', {name: 'Commit merge', exact: true}).click();
          // The recovery control is rendered disabled during the original POST.
          // Wait for its actual failed transport result, not merely its presence.
          await panel(page).getByRole('alert').filter({hasText: 'We could not confirm this merge.'}).waitFor();
          await panel(page).getByRole('button', {name: 'Check or retry this merge', exact: true}).and(page.locator(':focus')).waitFor();
          assert.equal(await panel(page).getByRole('button', {name: 'Check or retry this merge', exact: true}).isEnabled(), true);
        } finally {await page.unroute('**/api/crm/merges', abortCommitted);}
        if (interceptionError) throw interceptionError; assert.ok(actual); assert.equal(writes.length, beforeAbortCount + 1);
        assert.equal(await panel(page).getByRole('textbox', {name: 'Reason for merging', exact: true}).isDisabled(), true);
        const committedBeforeRecovery = await snapshot(harness, account.tenantId, [staleSource.partyId, staleTarget.partyId]);
        assertMerged(staleBefore, committedBeforeRecovery, actual, account.owner.identityId); axe.push(await audit(page, 'uncertain-commit'));
        const recovery = responseFor(page, '/api/crm/merges', 'POST'); await panel(page).getByRole('button', {name: 'Check or retry this merge', exact: true}).click();
        const recovered = await result(recovery); assert.equal(recovered.replayed, true); assert.deepEqual(recovered, {...actual, replayed: true}); await committed(page, recovered);
        assert.equal(writes.length, beforeAbortCount + 2); assert.deepEqual(writes.at(-1), writes.at(-2));
        assert.deepEqual(await snapshot(harness, account.tenantId, [staleSource.partyId, staleTarget.partyId]), committedBeforeRecovery);
        console.log(`Core merge: ${viewport.name} stale review and actual committed-abort replay verified`);

        // Two people with history, and a link between them that stops the merge until it is ended.
        const blockedSource = await createParty(page, 'person', `Duplicate source ${suffix}`), blockedTarget = await createParty(page, 'person', `Duplicate survivor ${suffix}`);
        await giveHistory(harness, account, blockedSource.partyId);
        await relate(harness, account.tenantId, blockedSource.partyId, blockedTarget.partyId);
        await selectParty(page, blockedSource);
        const noting = responseFor(page, `/api/crm/subjects/${blockedSource.partyId}/activities`, 'POST');
        await page.locator('[data-action="activity"]').click();
        const activity = page.getByRole('form', {name: 'Record activity', exact: true});
        await activity.getByLabel('What happened?', {exact: true}).fill(`Earlier visit ${suffix}`);
        await activity.getByRole('button', {name: 'Record activity', exact: true}).click(); await result(noting, 201);
        await selectParty(page, blockedSource);
        const blockedBefore = await snapshot(harness, account.tenantId, [blockedSource.partyId, blockedTarget.partyId]);
        const query = panel(page).getByLabel('Search actual records', {exact: true}), survivor = panel(page).getByRole('combobox', {name: 'Survivor record', exact: true});
        const previewButton = panel(page).getByRole('button', {name: 'Preview merge', exact: true});
        await query.focus(); await page.keyboard.type(blockedTarget.displayName);
        const searching = page.waitForResponse(response => new URL(response.url()).searchParams.get('search') === blockedTarget.displayName);
        await tabTo(page, panel(page).getByRole('button', {name: 'Search records', exact: true})); await page.keyboard.press('Enter'); await result(searching);
        await tabTo(page, survivor); await page.keyboard.type(blockedTarget.displayName);
        assert.equal(await survivor.inputValue(), blockedTarget.partyId);
        const refusing = responseFor(page, '/api/crm/merges/preview', 'POST');
        await tabTo(page, previewButton); await page.keyboard.press('Enter');
        const blocked = await result(refusing); assert.equal(blocked.eligible, false); assert.equal(blocked.reviewedToken, null);
        assert.deepEqual(blocked.blockers.map(blocker => blocker.code), ['RELATIONSHIP_ACTIVE']);
        const reasons = panel(page).getByRole('list', {name: 'Reasons this pair cannot be merged', exact: true});
        await reasons.and(page.locator(':focus')).waitFor();
        assert.deepEqual(await reasons.getByRole('listitem').allTextContents(), blocked.blockers.map(blocker => blocker.message));
        assert.equal(await panel(page).getByRole('textbox', {name: 'Reason for merging', exact: true}).count(), 0);
        assert.equal(await panel(page).getByRole('button', {name: 'Commit merge', exact: true}).count(), 0);
        assert.deepEqual(await snapshot(harness, account.tenantId, [blockedSource.partyId, blockedTarget.partyId]), blockedBefore); axe.push(await audit(page, 'blocked-relationship'));
        const viewerContext = await browser.newContext(options); viewerContext.setDefaultTimeout(15_000); observe(viewerContext);
        try {
          const viewer = await viewerContext.newPage(); await login(viewer, harness.origin, account.viewer, 'viewer'); await openPeople(viewer, mobile); await selectParty(viewer, source);
          await panel(viewer).getByRole('button', {name: 'Open survivor', exact: true}).waitFor(); assert.equal(await panel(viewer).getByRole('button', {name: 'Commit merge', exact: true}).count(), 0);
          const denied = await viewer.evaluate(async ({source, target, token, reason, key}) => {
            const me = await fetch('/api/auth/me').then(response => response.json());
            const headers = {'Content-Type': 'application/json', 'X-CSRF-Token': me.csrfToken};
            const preview = await fetch('/api/crm/merges/preview', {method: 'POST', headers, body: JSON.stringify({sourcePartyId: source.partyId, targetPartyId: target.partyId, sourceVersion: source.version, targetVersion: target.version})});
            await preview.text();
            const commit = await fetch('/api/crm/merges', {method: 'POST', headers: {...headers, 'Idempotency-Key': key}, body: JSON.stringify({reviewedToken: token, reason})});
            await commit.text();
            return {role: me.membership.role, csrf: Boolean(me.csrfToken), preview: preview.status, commit: commit.status};
          }, {source: blockedSource, target: blockedTarget, token: fresh.reviewedToken, reason, key: randomUUID()});
          assert.deepEqual(denied, {role: 'viewer', csrf: true, preview: 403, commit: 403});
          assert.deepEqual(await snapshot(harness, account.tenantId, [blockedSource.partyId, blockedTarget.partyId]), blockedBefore);
          assert.deepEqual(await snapshot(harness, account.tenantId, [staleSource.partyId, staleTarget.partyId]), committedBeforeRecovery);
          axe.push(await audit(viewer, 'viewer-retained-original'));
          await panel(viewer).getByRole('button', {name: 'Open survivor', exact: true}).click();
          await earlierRecord(viewer, source, type).waitFor();
        } finally {await viewerContext.close();}

        // Fix the blocker, review again, merge and open the survivor, by keyboard.
        const links = page.getByRole('region', {name: 'Relationship links', exact: true});
        await links.getByRole('button', {name: 'End link', exact: true}).focus(); await page.keyboard.press('Enter');
        const ending = links.getByRole('form', {name: 'Change relationship link', exact: true});
        await ending.getByLabel('End date', {exact: true}).fill(new Date().toISOString().slice(0, 10));
        await ending.getByRole('textbox', {name: 'Reason', exact: true}).focus(); await page.keyboard.type('Both records describe one person.');
        await tabTo(page, ending.getByRole('button', {name: 'Confirm end link', exact: true})); await page.keyboard.press('Enter');
        await links.getByRole('status').filter({hasText: 'Relationship link ended.'}).waitFor();
        const allowing = responseFor(page, '/api/crm/merges/preview', 'POST');
        await previewButton.focus(); await page.keyboard.press('Enter');
        const allowed = await result(allowing); assert.equal(allowed.eligible, true, JSON.stringify(allowed.blockers));
        await panel(page).getByRole('heading', {name: 'Review the direction', exact: true}).and(page.locator(':focus')).waitFor();
        await panel(page).getByText('These facts differ between the two records: Name', {exact: false}).waitFor();
        await panel(page).getByText('A merge cannot be undone.', {exact: true}).waitFor();
        axe.push(await audit(page, 'history-review'));
        await panel(page).getByRole('heading', {name: 'Review the direction', exact: true}).focus();
        await tabTo(page, panel(page).getByRole('textbox', {name: 'Reason for merging', exact: true})); await page.keyboard.type(reason);
        await tabTo(page, panel(page).getByRole('checkbox')); await page.keyboard.press('Space');
        const combining = responseFor(page, '/api/crm/merges', 'POST');
        await tabTo(page, panel(page).getByRole('button', {name: 'Commit merge', exact: true})); await page.keyboard.press('Enter');
        const combined = await result(combining); await committed(page, combined);
        await panel(page).getByText(/Retained original:/).and(page.locator(':focus')).waitFor();
        await panel(page).getByRole('button', {name: 'Open survivor', exact: true}).focus(); await page.keyboard.press('Enter');
        await heading(page, blockedTarget).waitFor();
        const sections = page.locator('.person-sections');
        await sections.getByRole('listitem').filter({hasText: /^Gift, .*100\.01.*recorded under Duplicate source /}).waitFor();
        axe.push(await audit(page, 'survivor-with-history', sections));
        // The survivor leads back to the record that still holds the earlier timeline, by keyboard.
        const earlier = earlierRecords(page);
        await earlier.getByText('Links to other people and organizations, contact details, timeline entries, tasks, notes and documents from before the merge are kept there.', {exact: true}).waitFor();
        axe.push(await audit(page, 'earlier-records', earlier));
        await earlierRecord(page, blockedSource).focus(); await page.keyboard.press('Enter');
        await heading(page, blockedSource).waitFor();
        assert.equal(new URL(page.url()).searchParams.get('id'), blockedSource.partyId);
        await sections.getByRole('listitem').filter({hasText: `Earlier visit ${suffix}`}).waitFor();
        assert.deepEqual(errors, []); assert.deepEqual(remote, []); assert.deepEqual(serverErrors, []);
        journeys.push({viewport: viewport.name, dimensions: {width: viewport.width, height: viewport.height}, partyType: type,
          sourcePartyId: source.partyId, targetPartyId: target.partyId, mergeId: normal.merge.mergeId, recoveredMergeId: recovered.merge.mergeId,
          weakUnicodeSuggestions: true, manualTarget: true, explicitDirection: true, persistedReload: true, originalSubtypesPreserved: true,
          subjectIdentityPreserved: true, priorEventsPreserved: true, survivorNavigation: true, staleReview: true, freshConfirmation: true,
          committedAbortRecovery: true, exactKeyReplay: true, replayed: recovered.replayed, noDuplicateLedgerOrAudit: true,
          blockedReferencesPreserved: true, blockerFixedByKeyboard: true, earlierWorkUnderSurvivor: true, earlierRecordsReachable: true, viewerReadOnly: true, viewerPreviewStatus: 403, viewerCommitStatus: 403, noOverflow: true, axe});
        console.log(`Core merge: ${viewport.name} passed`);
      } finally {await context.close();}
    }
    assert.equal(harness.securityEvents.filter(event => event.status >= 500).length, 0);
  } finally {
    try {await closeCoreAcceptance(browser, cleanupHarness);}
    finally {process.removeListener('SIGINT', interrupted); process.removeListener('SIGTERM', interrupted);}
  }
  return {mode: 'journey', scope: 'core-merge-workflows', schemaVersion: harness.schemaVersion, cleanup: true, journeys,
    excluded: ['financial consolidation', 'document transfer', 'backup/restore execution', 'expired-token replay timing', 'production deployment', 'whole Core acceptance']};
}
