const assert = require('assert');
const { test } = require('node:test');
const { createHarness } = require('./r3-stage-c-harness');

// Step 4 is restored from a cached result on every page load. The cache remembers whether Push/Sync
// were possible when the scan finished; the init plugin detection knows whether they are possible NOW.
// Driven through production: scanner.js loads, restores Step 4 from localStorage, its own
// detectPlugins() answer arrives, and Step 4 follows it.

function flush() { return new Promise(function (r) { setImmediate(r); }); }

function cached(extra) {
  return JSON.stringify(Object.assign({
    job_id: 'job1', safe_count: 2, agg_count: 1, can_push: false, external_only: false,
    total_pages: 1, pages: [], scan_id: 's1', has_active_cu_rules: false,
    apply_safe_count: 2, apply_aggressive_count: 1,
  }, extra || {}));
}

// Boots the page with a cached result; the detect answer is held back until release() is called.
function boot(storage, detect) {
  let release;
  const gate = new Promise(function (r) { release = r; });
  const h = createHarness({
    extraIds: ['cu-readiness-state', 'step-4'],
    localStorage: storage,
    fetch: function (url, opts) {
      const action = opts && opts.body ? opts.body.get('action') : null;
      if (action === 'drspeed_aias_detect_plugins') {
        return gate.then(() => ({ ok: true, json: () => Promise.resolve({ success: true, data: detect }) }));
      }
      // No scan is running: the server's answer (wp_send_json_error( 'No active job' )). A generic
      // { success: true } here would make the init active-job check jump to Step 3 and start polling.
      if (action === 'drspeed_aias_check_job') {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: false, data: 'No active job' }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {} }) });
    },
  });
  return { h, release: async function () { release(); await flush(); await flush(); } };
}
const result = (h) => JSON.parse(h.sandbox.localStorage.getItem('drspeed_aias_result'));
const ACTIVE = { cu_missing: false, cu_state: 'active', soft_block: {}, can_push: true, has_active_cu_rules: false };
const GONE   = { cu_missing: true, cu_state: 'missing', soft_block: {}, can_push: false, has_active_cu_rules: false };

test('cache says no, the server says yes: Sync and Push appear and the cache is rewritten', async () => {
  const b = boot({ drspeed_aias_result: cached() }, ACTIVE);
  assert.notStrictEqual(b.h.els['cu-btn-sync'].style.display, '', 'not shown by the cached render (non-vacuity)');
  assert.strictEqual(b.h.els['cu-cu-status-title'].textContent, 'Manual import available');
  await b.release();
  assert.strictEqual(b.h.els['cu-btn-sync'].style.display, '');
  assert.strictEqual(b.h.els['cu-btn-push'].style.display, '');
  assert.strictEqual(b.h.els['cu-btn-sync'].disabled, false);
  assert.strictEqual(b.h.els['cu-cu-status-title'].textContent, 'Code Unloader is active');
  assert.strictEqual(result(b.h).can_push, true);
});

test('cache says yes, Code Unloader was deactivated: Sync and Push are hidden and the cache is rewritten', async () => {
  const b = boot({ drspeed_aias_result: cached({ can_push: true }) }, GONE);
  assert.strictEqual(b.h.els['cu-btn-sync'].style.display, '', 'shown by the cached render (non-vacuity)');
  await b.release();
  assert.strictEqual(b.h.els['cu-btn-sync'].style.display, 'none');
  assert.strictEqual(b.h.els['cu-btn-push'].style.display, 'none');
  assert.strictEqual(result(b.h).can_push, false);
});

test('has_active_cu_rules follows the server too', async () => {
  const b = boot({ drspeed_aias_result: cached({ can_push: true }) }, Object.assign({}, ACTIVE, { has_active_cu_rules: true }));
  await b.release();
  assert.strictEqual(result(b.h).has_active_cu_rules, true);
});

test('nothing changed: no second render', async () => {
  const b = boot({ drspeed_aias_result: cached({ can_push: true }) }, ACTIVE);
  const before = b.h.els['cu-result-summary'].textContent;
  b.h.els['cu-result-summary'].textContent = 'MARK';
  await b.release();
  assert.strictEqual(b.h.els['cu-result-summary'].textContent, 'MARK', 'Step 4 was not rendered again');
  assert.ok(before.length > 0, 'the cached render did draw the summary (non-vacuity)');
});

test('a payload without the two keys patches nothing', async () => {
  const b = boot({ drspeed_aias_result: cached({ can_push: true }) }, { cu_missing: true, soft_block: {} });
  await b.release();
  assert.strictEqual(result(b.h).can_push, true);
  assert.strictEqual(b.h.els['cu-btn-sync'].style.display, '');
});

test('re-render keeps the partial banner', async () => {
  const b = boot({ drspeed_aias_result: cached() }, ACTIVE);
  b.h.sandbox.window.__cuTest.renderPartialBanner({ status: 'user_cancel', completed: 1, total: 3, remainder_urls: ['https://site.test/b', 'https://site.test/c'] });
  assert.ok(/cu-partial-requeue-btn/.test(b.h.els['cu-banner-area'].innerHTML), 'the partial banner is on screen (non-vacuity)');
  await b.release();
  assert.strictEqual(b.h.els['cu-btn-sync'].style.display, '', 'Step 4 was re-rendered');
  assert.ok(/cu-partial-requeue-btn/.test(b.h.els['cu-banner-area'].innerHTML), 'the re-queue banner survived');
});

test('re-render keeps the Sync-only Push lock of a re-queued scan', async () => {
  const b = boot({ drspeed_aias_result: cached({ can_push: true }), drspeed_aias_requeue_job1: '1' },
    Object.assign({}, ACTIVE, { has_active_cu_rules: true }));
  assert.strictEqual(b.h.sandbox.localStorage.getItem('drspeed_aias_requeue_job1'), null, 'the first render consumed the marker (non-vacuity)');
  await b.release();
  assert.strictEqual(b.h.els['cu-btn-push'].disabled, true, 'Push stays locked so it cannot replace already-pushed rules');
  assert.strictEqual(b.h.els['cu-btn-sync'].disabled, false);
});

test('no re-render when Step 4 is not the current step', async () => {
  const b = boot({ drspeed_aias_result: cached() }, ACTIVE);
  b.h.els['drspeed-aias-app'].setAttribute('data-current-step', '1');
  await b.release();
  assert.strictEqual(b.h.els['drspeed-aias-app'].getAttribute('data-current-step'), '1', 'the user was not pulled back to Step 4');
  assert.strictEqual(result(b.h).can_push, true, 'the cache is still corrected');
});

test('no re-render while a Sync or Push is in flight', async () => {
  const b = boot({ drspeed_aias_result: cached({ can_push: true }) }, GONE);
  b.h.els['cu-sync-push-busy'].textContent = 'Syncing…';
  await b.release();
  assert.strictEqual(b.h.els['cu-sync-push-busy'].textContent, 'Syncing…', 'the busy line was not cleared');
  assert.strictEqual(b.h.els['cu-btn-sync'].style.display, '', 'buttons untouched mid-request');
  assert.strictEqual(result(b.h).can_push, false);
});

test('no cached result: nothing to patch, nothing throws', async () => {
  const b = boot({}, ACTIVE);
  await b.release();
  assert.strictEqual(b.h.sandbox.localStorage.getItem('drspeed_aias_result'), null);
});

test('only the two booleans reach the cache: other payload fields and non-boolean values are ignored', async () => {
  const b = boot({ drspeed_aias_result: cached() }, Object.assign({}, ACTIVE, {
    safe_count: 999, pages: [{ url: '<img src=x onerror=alert(1)>' }], job_id: 'evil',
  }));
  await b.release();
  const r = result(b.h);
  assert.strictEqual(r.can_push, true, 'the patch did run (non-vacuity)');
  assert.deepStrictEqual(Object.keys(r).sort(), Object.keys(JSON.parse(cached())).sort(), 'no key added to the cache');
  assert.strictEqual(r.safe_count, 2);
  assert.strictEqual(r.job_id, 'job1');
  assert.deepStrictEqual(r.pages, []);

  const s = boot({ drspeed_aias_result: cached() }, Object.assign({}, ACTIVE, { can_push: 'true' }));
  await s.release();
  assert.strictEqual(result(s.h).can_push, false, 'a string "true" is not a boolean: nothing patched');
});

// The credit tile shows the balance left after the scan. On a restored screen the balance from the
// detect answer is already the CURRENT balance (the scan was charged before this page view), so a
// re-render triggered by that answer must not subtract the scan's credits a second time.
const PAID_PAGES = [
  { n: 1, url: 'https://site.test/a', status_class: 'ok', status_label: 'OK', credits: 1, safe: 1, aggressive: 0, needed: 1, kept_count: 0 },
  { n: 2, url: 'https://site.test/b', status_class: 'ok', status_label: 'OK', credits: 1, safe: 1, aggressive: 0, needed: 1, kept_count: 0 },
  { n: 3, url: 'https://site.test/c', status_class: 'ok', status_label: 'OK', credits: 1, safe: 0, aggressive: 1, needed: 1, kept_count: 0 },
];

test('re-render after the detect answer keeps the server balance in the credit tile', async () => {
  const b = boot({ drspeed_aias_result: cached({ total_pages: 3, pages: PAID_PAGES }) },
    Object.assign({}, ACTIVE, { balance: 100 }));
  await b.release();
  assert.strictEqual(b.h.els['cu-btn-sync'].style.display, '', 'Step 4 was re-rendered (non-vacuity)');
  assert.strictEqual(b.h.els['cu-metric-credits'].textContent, '3', 'the re-render counted the scan credits (non-vacuity)');
  assert.strictEqual(b.h.els['cu-metric-balance'].textContent, '100', 'nothing was charged: the tile shows the server balance');
});

test('a scan finished in this page view still shows the balance minus its credits', () => {
  const h = createHarness({ extraIds: ['cu-readiness-state', 'step-4'] });
  h.sandbox.window.__cuTest.restoreStep4({
    jobId: 'job1', safeCount: 2, aggCount: 1, canPush: true, externalOnly: false, bannerData: {},
    urlsScanned: 3, pages: PAID_PAGES, scanId: 's1', hasActiveCuRules: false, availableBalance: 100,
  });
  assert.strictEqual(h.els['cu-metric-balance'].textContent, '97');
});
