const assert = require('assert');
const { test } = require('node:test');
const { createHarness } = require('./r3-stage-c-harness');
const MAP = require('./fixtures/copy-map.json');

// The results-screen banner, through the real path: a finished (or cancelled) scan ->
// buildResult() -> the bannerData projection -> restoreStep4() -> renderBrokenBanner().
// Only the build_result AJAX body is supplied, so a field the projection drops never arrives.

const SENTENCE = 'Pages with no results weren\'t charged.';
function flush() { return new Promise((r) => setImmediate(r)); }
const text = (html) => String(html).replace(/<[^>]+>/g, ' ').replace(/&#39;/g, '\'').replace(/\s+/g, ' ');
const row = (n, statusClass, credits) => ({ n, url: 'https://site.test/p' + n, status_class: statusClass, status_label: statusClass,
  survivor_device: '', credits, safe: 0, aggressive: 0, needed: 0 });

function boot(data, map) {
  const d = Object.assign({ scan_id: 's1', total_pages: 3, safe_count: 1, aggressive_count: 0, can_push: true, has_internal_rules: true,
    pages: [], pages_blocked: { desktop: 0, mobile: 0 }, blocked_reasons: {}, blocked_stacks: {},
    pages_errored: { count: 0, reasons: {} }, pages_one_device: 0, pages_one_device_with_rules: 0 }, data);
  const sent = [];
  const h = createHarness({ fetch: (u, o) => {
    const a = o && o.body ? o.body.get('action') : null;
    if (a === 'drspeed_aias_build_result') sent.push(o.body.get('terminal_source'));
    return Promise.resolve({ ok: true, json: () => Promise.resolve(a === 'drspeed_aias_build_result' ? { success: true, data: d } : { success: true, data: {} }) });
  } });
  if (map !== null) h.sandbox.drspeedAiasReasonCopy = map || MAP;
  // Record every write to the banner slot: on a cancelled scan the partial banner replaces
  // this one a moment later, so the final markup alone would prove nothing.
  const area = h.els['cu-broken-banner-area'];
  const prop = Object.getOwnPropertyDescriptor(area, 'innerHTML');
  const writes = [];
  Object.defineProperty(area, 'innerHTML', { configurable: true,
    get() { return prop.get.call(area); },
    set(v) { writes.push(String(v)); prop.set.call(area, v); } });
  return { h, area, writes, sent };
}

async function finished(data, map) {
  const b = boot(data, map);
  b.h.sandbox.window.__cuTest.handleStatusUpdate({ status: 'complete', total: 3, completed: 3, pages: [] });
  await flush(); await flush();
  return b;
}

async function cancelled(data) {
  const b = boot(data);
  b.h.els['cu-btn-cancel'].click();          // the real Cancel handler: confirm -> cancel_job -> buildResult({ status: 'user_cancel' })
  for (let i = 0; i < 6; i++) await flush();
  return b;
}

const BLOCKED_BOTH = { pages_blocked: { desktop: 1, mobile: 1 }, blocked_reasons: { tier1_http_4xx: 2 } };
const ONE_DEVICE = { pages_blocked: { desktop: 1, mobile: 0 }, blocked_reasons: { tier2_cf_challenge: 1 }, pages_one_device: 1, pages_one_device_with_rules: 1 };

[['tier1_http_4xx', 'site denial (4xx)'], ['tier1_http_5xx', 'site error (5xx)']].forEach(function (c) {
  test('a page refused with ' + c[0] + ' is listed in the banner with its reason', async () => {
    const reasons = {}; reasons[c[0]] = 1;
    const b = await finished({ pages_blocked: { desktop: 1, mobile: 0 }, blocked_reasons: reasons, pages: [row(1, 'error', 0)] });
    const out = text(b.area.innerHTML);
    assert.ok(out.includes('Some pages couldn\'t be fully scanned'), 'the banner is shown');
    assert.ok(out.includes('Desktop scanner blocked on 1 of 3 pages.'), 'it counts the page');
    assert.ok(out.includes('(' + c[1] + ')'), 'it names the reason');
  });
});

test('a listed page with 0 credits: the sentence is shown, inside the banner body', async () => {
  const b = await finished(Object.assign({}, BLOCKED_BOTH, { pages: [row(1, 'error', 0), row(2, 'ok', 1)] }));
  assert.ok(text(b.area.innerHTML).includes(SENTENCE));
  assert.ok(/weren&#39;t charged\.<\/p><p><button/.test(b.area.innerHTML), 'last sentence of the body paragraph');
  assert.deepStrictEqual(b.sent, [''], 'a finished scan sends no terminal source');
});

test('mixed result: one page with no results (0) and one one-device page with results (1) shows the sentence', async () => {
  const b = await finished(Object.assign({}, BLOCKED_BOTH, { pages: [row(1, 'blocked', 0), row(2, 'partial', 1)] }));
  assert.ok(text(b.area.innerHTML).includes(SENTENCE));
});

test('a banner that lists only charged pages does not show the sentence', async () => {
  const b = await finished(Object.assign({}, ONE_DEVICE, { pages: [row(1, 'partial', 1), row(2, 'ok', 1)] }));
  assert.ok(text(b.area.innerHTML).includes('Desktop scanner blocked on 1 of 3 pages.'), 'the banner is shown (non-vacuity)');
  assert.ok(!text(b.area.innerHTML).includes(SENTENCE));
});

test('a 0-credit row the banner does not list (a clean page with nothing to unload) does not trigger the sentence', async () => {
  const b = await finished(Object.assign({}, ONE_DEVICE, { pages: [row(1, 'partial', 1), row(2, 'ok', 0), row(3, 'cancelled', 0)] }));
  assert.ok(text(b.area.innerHTML).includes('Desktop scanner blocked'), 'the banner is shown (non-vacuity)');
  assert.ok(!text(b.area.innerHTML).includes(SENTENCE));
});

test('an unfinished page with 0 credits shows the sentence', async () => {
  const b = await finished({ pages_errored: { count: 1, reasons: { page_time_limit: 1 } }, pages: [row(1, 'error', 0)] });
  assert.ok(text(b.area.innerHTML).includes(SENTENCE));
});

test('credits stored as text still count; a row without a credits value does not', async () => {
  let b = await finished(Object.assign({}, BLOCKED_BOTH, { pages: [row(1, 'error', '0')] }));
  assert.ok(text(b.area.innerHTML).includes(SENTENCE));
  b = await finished(Object.assign({}, BLOCKED_BOTH, { pages: [row(1, 'error', undefined), row(2, 'partial', null)] }));
  assert.ok(text(b.area.innerHTML).includes('blocked on 1 of 3 pages'), 'the banner is shown (non-vacuity)');
  assert.ok(!text(b.area.innerHTML).includes(SENTENCE));
});

test('a scan cancelled by the user never shows the sentence, even with a 0-credit listed page', async () => {
  const b = await cancelled(Object.assign({}, BLOCKED_BOTH, { pages: [row(1, 'error', 0), row(2, 'partial', 1)] }));
  assert.deepStrictEqual(b.sent, ['user_cancel'], 'the cancel path ran');
  assert.ok(b.writes.some((w) => text(w).includes('Some pages couldn\'t be fully scanned')), 'the banner was drawn (non-vacuity)');
  assert.ok(!b.writes.some((w) => text(w).includes(SENTENCE)), 'never, in any write');
});

test('without a localized copy map the English sentence is used; a map without the key falls back per key', async () => {
  let b = await finished(Object.assign({}, BLOCKED_BOTH, { pages: [row(1, 'error', 0)] }), null);
  assert.ok(text(b.area.innerHTML).includes(SENTENCE));
  const older = JSON.parse(JSON.stringify(MAP)); delete older.no_charge;
  b = await finished(Object.assign({}, BLOCKED_BOTH, { pages: [row(1, 'error', 0)] }), older);
  assert.ok(text(b.area.innerHTML).includes(SENTENCE));
  assert.ok(!/undefined/.test(b.area.innerHTML));
});

test('the sentence is escaped like its neighbours, and the JS default equals the PHP copy map', async () => {
  const hostile = JSON.parse(JSON.stringify(MAP)); hostile.no_charge = '<img src=x onerror=alert(1)>';
  const b = await finished(Object.assign({}, BLOCKED_BOTH, { pages: [row(1, 'error', 0)] }), hostile);
  assert.ok(!/<img/.test(b.area.innerHTML), 'markup in the map is escaped');
  assert.strictEqual(MAP.no_charge, SENTENCE);
  assert.strictEqual(b.h.sandbox.window.__cuTest.bannerCopyDefaults.no_charge, SENTENCE);
});
