const READY_MS = 60_000;
const DOWN_MS = 10_000;

/**
 * Whether uploads may be offered. Only a scanner with a live probe() qualifies.
 * A good answer is kept for 60 s and a bad one for 10 s; callers share one probe
 * in flight. Nothing probes at start-up, so a dead scanner never stops the app.
 * scan() is scanDocument, closing the gate as soon as a scan gets no answer.
 */
export function createScannerHealth(scanDocument, {clock = Date.now} = {}) {
  let ready = false;
  let expires = 0;
  let flight = null;
  let failures = 0;
  const failed = () => {
    failures++;
    ready = false;
    expires = clock() + DOWN_MS;
  };
  return Object.freeze({
    available() {
      if (typeof scanDocument?.probe !== 'function') return Promise.resolve(false);
      if (clock() < expires) return Promise.resolve(ready);
      return flight ??= (async () => {
        const seen = failures;
        let answer = false;
        try { answer = (await scanDocument.probe())?.status === 'ready'; } catch { /* Not ready. */ }
        // A scan that failed while this probe was out is newer evidence.
        if (seen !== failures) return false;
        ready = answer;
        expires = clock() + (answer ? READY_MS : DOWN_MS);
        return answer;
      })().finally(() => { flight = null; });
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
