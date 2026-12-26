import {setTimeout as sleep} from 'node:timers/promises';

const READY_MS = 60_000;
const DOWN_MS = 10_000;
const PROBE_GAP_MS = 1000;
const SCAN_LOG_MS = 60_000;
const CODES = {stale_signatures: 'stale_signatures', invalid_reply: 'bad_reply', reply_too_large: 'bad_reply'};

/**
 * Whether uploads may be offered, shared by every upload path in this process.
 * One probe runs at a time and probes start at least a second apart. A ready
 * answer holds for 60 s, anything else for 10 s. A failed scan says nothing
 * about other people's files, so it only expires the answer: the next check
 * probes again, and a probe that started before the failure is not believed.
 * The log gets a reason code when the gate opens or closes, and a fixed code, at
 * most once a minute, when scans fail: the probe can pass while every scan fails.
 * It never gets anything about a file, tenant or person, or any error text.
 */
export function createScannerHealth(scanDocument, {clock = Date.now, wait = sleep, log = () => {}} = {}) {
  let ready = false;
  let expires = 0;
  let probed = -Infinity;
  let flight = null;
  let failures = 0;
  let open = true;
  let reported = -Infinity;
  function failed() {
    failures++;
    expires = 0;
    if (clock() - reported < SCAN_LOG_MS) return;
    reported = clock();
    try { log({level: 'warn', event: 'scanner_scan', code: 'scan_failed'}); } catch {}
  }
  function record(answer) {
    const next = answer?.status === 'ready';
    if (next === open) return next;
    open = next;
    try {
      log({level: next ? 'info' : 'warn', event: 'scanner_gate', code: next ? 'recovered' : CODES[answer?.reason] ?? 'unreachable'});
    } catch {}
    return next;
  }
  async function check() {
    // A second attempt covers one failure landing during the first. Past that, stay closed.
    for (let attempt = 0; attempt < 2; attempt++) {
      const pause = Math.min(PROBE_GAP_MS, probed + PROBE_GAP_MS - clock());
      if (pause > 0) await wait(pause);
      const seen = failures;
      probed = clock();
      let answer;
      try { answer = await scanDocument.probe(); } catch {}
      if (seen !== failures) continue;
      ready = record(answer);
      expires = clock() + (ready ? READY_MS : DOWN_MS);
      return ready;
    }
    return false;
  }
  return Object.freeze({
    available() {
      if (typeof scanDocument?.probe !== 'function') return Promise.resolve(false);
      if (clock() < expires) return Promise.resolve(ready);
      return flight ??= check().finally(() => { flight = null; });
    },
    async scan(input) {
      try {
        const receipt = await scanDocument(input);
        if (receipt?.status === 'unavailable') failed();
        return receipt;
      } catch (error) {
        failed();
        throw error;
      }
    }
  });
}
