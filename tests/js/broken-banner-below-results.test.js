// 1.9.13 — the "Some pages couldn't be fully scanned" notice renders into #cu-broken-banner-area
// (below the page results, under Run Another Scan), not #cu-banner-area at the top. The killed /
// partial notices keep the top slot, and the two stay mutually exclusive exactly as when they
// shared one slot: the last one rendered wins. Runs the REAL admin/js/scanner.js through the
// production restoreStep4 / renderPartialBanner paths.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createHarness } = require('./r3-stage-c-harness');

const blockedResult = () => ({ jobId: 'j', safeCount: 0, aggCount: 1, canPush: true, externalOnly: false, hasInternalRules: true,
  bannerData: { scan_id: 's1', pages_blocked: { desktop: 1, mobile: 0 }, blocked_reasons: { tier1_http_rate_limit: 1 } },
  urlsScanned: 1, pages: [], scanId: 's1', hasActiveCuRules: false });
const top = (h) => h.els['cu-banner-area'].innerHTML || '';
const bottom = (h) => h.els['cu-broken-banner-area'].innerHTML || '';

const failed = [];
function arm(name, fn) {
  try { fn(); console.log('OK ' + name); }
  catch (e) { failed.push(name); console.error('RED ' + name + ': ' + e.message); }
}

arm('the blocked-pages notice renders below the results, the top slot stays empty', () => {
  const h = createHarness();
  h.sandbox.window.__cuTest.restoreStep4(blockedResult());
  assert.ok(bottom(h).includes('drspeed-aias-broken-banner'), 'notice in #cu-broken-banner-area');
  assert.ok(bottom(h).includes('drspeed-aias-dismiss-banner'), 'with its dismiss button');
  assert.strictEqual(top(h), '', 'nothing in #cu-banner-area');
});

arm('a partial banner rendered after it replaces it (top slot), as before the move', () => {
  const h = createHarness(); const T = h.sandbox.window.__cuTest;
  T.restoreStep4(blockedResult());
  assert.ok(bottom(h).includes('drspeed-aias-broken-banner'), 'precondition: notice up');
  T.renderPartialBanner({ status: 'killed', completed: 0, total: 1, remainder_urls: [] });
  assert.ok(top(h).includes('stopped by an administrator'), 'killed banner at the top');
  assert.strictEqual(bottom(h), '', 'the blocked-pages notice is gone');
});

arm('the blocked-pages notice rendered after a partial banner replaces it, as before the move', () => {
  const h = createHarness(); const T = h.sandbox.window.__cuTest;
  T.renderPartialBanner({ status: 'paused_exhausted', completed: 4, total: 10, remainder_urls: ['a', 'b'] });
  assert.ok(top(h).includes('cu-partial-requeue-btn'), 'precondition: partial banner up');
  T.restoreStep4(blockedResult());
  assert.strictEqual(top(h), '', 'the partial banner is gone');
  assert.ok(bottom(h).includes('drspeed-aias-broken-banner'), 'blocked-pages notice below the results');
});

arm('a page without the new slot (stale template) still shows the notice at the top', () => {
  const h = createHarness();
  delete h.els['cu-broken-banner-area'];
  h.sandbox.window.__cuTest.restoreStep4(blockedResult());
  assert.ok(top(h).includes('drspeed-aias-broken-banner'), 'falls back to #cu-banner-area');
});

arm('CSS: status text takes the row background; an empty slot takes no grid row', () => {
  const css = fs.readFileSync(path.join(__dirname, '../../admin/css/dr-speed-ai-assets-scanner-admin.css'), 'utf8');
  // (1,2,0) selector, so it beats every #drspeed-aias-app .cu-row-status--* (1,1,0) modifier.
  assert.match(css, /#drspeed-aias-app \.cu-url-table \.cu-row-status\s*\{\s*background:\s*transparent;\s*\}/, 'transparent status background');
  const last = css.lastIndexOf('background: transparent; }');
  const mods = css.lastIndexOf('.cu-row-status--partial {');
  assert.ok(last > mods, 'declared after the modifiers');
  assert.match(css, /\.cu-broken-banner-area:empty\s*\{\s*display:\s*none;\s*\}/, 'empty slot hidden');
});

if (failed.length) { console.error('FAILED: ' + failed.join(' | ')); process.exit(1); }
