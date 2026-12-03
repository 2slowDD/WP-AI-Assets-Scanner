const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { test } = require('node:test');
const { createHarness } = require('./r3-stage-c-harness');

// The Scan readiness panel, driven the way production drives it: scanner.js runs, its own init
// detectPlugins() posts drspeed_aias_detect_plugins, and the panel is built from that response.

function flush() { return new Promise(function (r) { setImmediate(r); }); }

async function panelFor(detect) {
  const h = createHarness({
    extraIds: ['cu-readiness-state', 'cu-readiness-summary', 'cu-readiness-card'],
    querySelectorAll: (sel, els) => sel === '.cu-soft-block-override'
      ? els['cu-plugin-warnings'].querySelectorAll('input.cu-soft-block-override') : [],
    fetch: function (url, opts) {
      const action = opts && opts.body ? opts.body.get('action') : null;
      const body = action === 'drspeed_aias_detect_plugins' ? { success: true, data: detect } : { success: true, data: {} };
      return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
    },
  });
  await flush(); await flush();
  const html = h.els['cu-plugin-warnings'].innerHTML;
  h.sandbox.window.__cuTest.setReadinessCompact(true);
  const summary = h.els['cu-readiness-summary'].children[0].textContent;
  return { h, html, state: h.els['cu-readiness-state'], summary };
}
const count = (html, needle) => html.split(needle).length - 1;

const TIPS = {
  cu_missing: true,
  soft_block: {},
  soft_warn: { 'Scripts to Footer': 'Moves scripts — scan still works but results may be incomplete.' },
  security_warn: { Wordfence: { reason: 'Wordfence can block some scan requests.', settings_url: 'https://site.test/wp-admin/admin.php?page=drspeed-aias-settings' } },
  cdn_notice: { name: 'cloudflare', settings_url: 'https://site.test/wp-admin/admin.php?page=drspeed-aias-settings#cu-cloudflare-waf-bypass' },
  auto_bypass: {}, auto_bypass_labels: {}, balance: 5,
};

test('no gate: the badge is green even with Code Unloader missing and tip rows shown', async () => {
  const p = await panelFor(TIPS);
  assert.strictEqual(p.state.textContent, 'Ready to scan');
  assert.strictEqual(p.state.className, 'cu-readiness-state is-ready');
  assert.strictEqual(count(p.html, 'cu-readiness-row is-tip'), 3, 'soft-warn, security and CDN rows are tips');
  assert.strictEqual(count(p.html, 'is-warning'), 0, 'no amber row');
  assert.strictEqual(count(p.html, 'is-critical'), 0, 'no red row');
  assert.strictEqual(count(p.html, 'aria-hidden="true">!</span>'), 0, 'no "!" icon');
  assert.strictEqual(count(p.html, '<span class="cu-readiness-badge">Tip</span>'), 3);
  assert.strictEqual(count(p.html, 'Review'), 0);
  assert.strictEqual(p.summary, '3 tips');
  assert.ok(!/warning/i.test(p.summary), 'the word "warning" is gone from the summary');
});

test('a soft block is the only red state, and the gate still works', async () => {
  const p = await panelFor(Object.assign({}, TIPS, { soft_block: { Hummingbird: 'Asset optimization active. Disable before scanning.' } }));
  assert.strictEqual(p.state.textContent, 'Action needed');
  assert.strictEqual(p.state.className, 'cu-readiness-state is-critical');
  assert.strictEqual(count(p.html, 'cu-readiness-row is-critical'), 1);
  assert.strictEqual(p.summary, '1 item to confirm · 3 tips');
  assert.strictEqual(p.h.els['cu-btn-next-1'].disabled, true, 'the scan is gated until the box is ticked');
  const box = p.h.els['cu-plugin-warnings'].querySelector('input.cu-soft-block-override');
  box.checked = true;
  p.h.els['cu-plugin-warnings']._fire('change');
  assert.strictEqual(p.h.els['cu-btn-next-1'].disabled, false);
  assert.strictEqual(p.h.els['cu-plugin-warnings']._listeners.change.length, 1, 'one change listener');
});

test('an after-throttle row stays amber and is counted as a note, not as a gate', async () => {
  const p = await panelFor({ cu_missing: false, soft_block: {}, soft_warn: {}, security_warn: {}, auto_bypass: {},
    last_scan_throttle: { name: 'origin', kind: 'origin' } });
  assert.strictEqual(p.state.textContent, 'Ready to scan');
  assert.strictEqual(count(p.html, 'cu-readiness-row is-warning'), 1);
  assert.strictEqual(count(p.html, 'aria-hidden="true">!</span>'), 1);
  assert.strictEqual(count(p.html, '<span class="cu-readiness-badge">Review</span>'), 1);
  assert.strictEqual(p.summary, '1 note from your last scan');
});

test('nothing to report: the fallback row and "Ready to scan"', async () => {
  const p = await panelFor({ cu_missing: false, soft_block: {}, soft_warn: {}, security_warn: {}, auto_bypass: {} });
  assert.ok(/Ready to discover pages/.test(p.html));
  assert.strictEqual(p.summary, 'Ready to scan');
});

test('singular and plural summary parts', async () => {
  const one = await panelFor({ cu_missing: false, soft_block: {}, soft_warn: {}, security_warn: {},
    auto_bypass: { 'wp-rocket': ['nowprocket'] }, auto_bypass_labels: { 'wp-rocket': 'WP Rocket' } });
  assert.strictEqual(one.summary, '1 automatic bypass');
  const many = await panelFor({ cu_missing: false,
    soft_block: { Hummingbird: 'x', 'W3 Total Cache': 'y' },
    soft_warn: { 'Scripts to Footer': 'z', 'Kinsta': 'k' }, security_warn: {},
    auto_bypass: { 'wp-rocket': ['nowprocket'], perfmatters: ['perfmattersoff'] },
    last_scan_throttle: { name: 'x', kind: 'unknown' } });
  assert.strictEqual(many.summary, '2 automatic bypasses · 2 items to confirm · 2 tips · 1 note from your last scan');
});

test('the Code Unloader row is informational and never counted', async () => {
  const p = await panelFor({ cu_missing: true, soft_block: {}, soft_warn: {}, security_warn: {}, auto_bypass: {} });
  assert.strictEqual(p.state.textContent, 'Ready to scan');
  assert.strictEqual(count(p.html, 'is-critical'), 0);
  assert.strictEqual(p.summary, 'Ready to scan');
});

// Rule: the two new neutral row styles keep a WCAG AA text contrast (>= 4.5:1).
function luminance(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [n >> 16, (n >> 8) & 255, n & 255].map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); })
    .reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
}
test('is-info / is-tip badge and icon colours meet 4.5:1', () => {
  const css = fs.readFileSync(path.join(__dirname, '../../admin/css/dr-speed-ai-assets-scanner-admin.css'), 'utf8');
  const seen = [];
  const re = /((?:#drspeed-aias-app\s+\.cu-readiness-row\.is-(?:info|tip)\s+\.cu-readiness-(?:icon|badge)\s*,?\s*)+)\{\s*background:\s*(#[0-9a-f]{6});\s*color:\s*(#[0-9a-f]{6});/gi;
  let m;
  while ((m = re.exec(css)) !== null) {
    const [l1, l2] = [luminance(m[2]), luminance(m[3])].sort((a, b) => b - a);
    const ratio = (l1 + 0.05) / (l2 + 0.05);
    (m[1].match(/is-(?:info|tip)\s+\.cu-readiness-(?:icon|badge)/g) || []).forEach((sel) => {
      seen.push(sel.replace(/\s+/g, ' '));
      assert.ok(ratio >= 4.5, sel + ': contrast ' + ratio.toFixed(2) + ':1');
    });
  }
  ['is-info .cu-readiness-icon', 'is-tip .cu-readiness-icon', 'is-info .cu-readiness-badge', 'is-tip .cu-readiness-badge']
    .forEach((sel) => assert.ok(seen.includes(sel), sel + ' has a rule with a background and a colour'));
});

test('after-throttle rows keep their exact wording', async () => {
  const base = { cu_missing: false, soft_block: {}, soft_warn: {}, security_warn: {}, auto_bypass: {} };
  const cdn = await panelFor(Object.assign({}, base, { last_scan_throttle: { name: 'cloudflare', kind: 'cdn', settings_url: 'https://site.test/s#cu-cloudflare-waf-bypass' } }));
  assert.ok(cdn.html.includes('<strong>Your last scan was rate-limited by Cloudflare</strong><p>Whoever manages it needs to allowlist the scanner; if that is you, <a href="https://site.test/s#cu-cloudflare-waf-bypass">open the Cloudflare WAF Bypass settings</a>. If your origin also enforces a limit, an exemption alone will not be enough.</p>'));
  const origin = await panelFor(Object.assign({}, base, { last_scan_throttle: { name: 'origin', kind: 'origin' } }));
  assert.ok(origin.html.includes('<strong>Your last scan was rate-limited by your origin server</strong><p>A CDN exemption will not help. Temporarily raise or disable Wordfence or host-level rate limiting before scanning.</p>'));
  const other = await panelFor(Object.assign({}, base, { last_scan_throttle: { name: 'x', kind: 'unknown' } }));
  assert.ok(other.html.includes('<strong>Your last scan hit rate-limiting (429)</strong><p>If your site is behind a CDN, set up the exemption; otherwise check your origin or server rate limits.</p>'));
});

test('a markup-carrying CDN name is escaped in the after-throttle row', async () => {
  const p = await panelFor({ cu_missing: false, soft_block: {}, soft_warn: {}, security_warn: {}, auto_bypass: {},
    last_scan_throttle: { name: '<img src=x onerror=1>', kind: 'cdn', settings_url: 'javascript:alert(1)"><b>' } });
  assert.ok(!p.html.includes('<img'), 'the name is text, not markup');
  assert.ok(!p.html.includes('"><b>'), 'the URL cannot close the attribute');
});
